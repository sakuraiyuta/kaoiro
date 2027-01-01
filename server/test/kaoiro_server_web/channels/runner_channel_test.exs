defmodule KaoiroServerWeb.RunnerChannelTest do
  use KaoiroServerWeb.ChannelCase, async: false

  import ExUnit.CaptureLog

  alias KaoiroServer.HostRegistry
  alias KaoiroServer.AgentStates

  defp join_runner(host_id) do
    {:ok, _reply, socket} =
      KaoiroServerWeb.RunnerSocket
      |> socket(nil, %{})
      |> subscribe_and_join(KaoiroServerWeb.RunnerChannel, "runner:" <> host_id)

    socket
  end

  defp register_payload(extra \\ %{}) do
    Map.merge(%{"cwd_allowlist" => ["/home/user/proj"]}, extra)
  end

  test "external declarations replace one host registration only after validation" do
    host = "external-registration"
    socket = join_runner(host)
    id = String.duplicate("a", 64)
    model = %{"value" => "small", "display_name" => "Small", "effort_levels" => ["low"]}
    ops = %{"version" => 1, "spawn" => true}
    row = %{"id" => id, "models" => [model], "operations" => ops}
    legacy = Map.delete(row, "operations")
    base = register_payload(%{"capabilities" => [id], "engines" => [row]})
    defaults = %{id => false}
    assert_reply push(socket, "register", Map.put(base, "in_flight_defaults", defaults)), :ok
    saved = HostRegistry.get(host)
    assert saved.in_flight_defaults == defaults

    invalid_rows =
      for(
        value <- [
          nil,
          [],
          false,
          %{},
          %{"version" => nil},
          %{"version" => "1"},
          %{"version" => 1.0},
          %{"version" => 0},
          %{"version" => -1}
        ],
        do: [%{row | "operations" => value}]
      ) ++
        for(
          key <- ~w(spawn resume enumerate_sessions refresh_engine_catalog),
          do: [%{row | "operations" => Map.put(ops, key, 1)}]
        ) ++
        for(
          bad <- [
            "claude",
            "claude-code",
            "codex",
            "antigravity",
            "grok",
            id <> "b",
            "Space",
            "a_b",
            "a\n",
            "外"
          ],
          do: [%{row | "id" => bad}]
        ) ++
        for(
          levels <- [nil, [], "low", [""], [1]],
          do: [%{row | "models" => [%{model | "effort_levels" => levels}]}]
        ) ++
        [
          [row, legacy],
          [legacy, row],
          [row, row],
          [%{row | "models" => [model, model]}],
          [%{row | "models" => [%{model | "value" => ""}]}]
        ]

    for rows <- invalid_rows do
      assert_reply push(socket, "register", %{base | "engines" => rows}), :error, %{
        reason: "invalid_engines"
      }

      assert HostRegistry.get(host) == saved
    end

    future = %{row | "operations" => %{"version" => 2, "spawn" => "unknown"}}

    for {capabilities, rows, value} <- [
          {[], [row], defaults},
          {[id], [], defaults},
          {[id], [legacy], defaults},
          {[id], [future], defaults},
          {[id], [%{row | "operations" => %{"version" => 1}}], defaults},
          {[id], [row], %{id => nil}},
          {[id], [row], []}
        ] do
      bad =
        Map.merge(base, %{
          "capabilities" => capabilities,
          "engines" => rows,
          "in_flight_defaults" => value
        })

      assert_reply push(socket, "register", bad), :error, %{reason: "invalid_register"}
      assert HostRegistry.get(host) == saved
    end

    for rows <- [[future], [legacy, legacy], [%{legacy | "id" => "claude"}], [row]] do
      assert_reply push(socket, "register", %{base | "engines" => rows}), :ok
      assert HostRegistry.get(host).engines == rows
    end
  end

  test "stop_agent records a runner intent only for an agent owned by the host" do
    host_id = "runner-stop-origin"
    agent_id = host_id <> ".a"
    socket = join_runner(host_id)
    assert_reply push(socket, "register", register_payload()), :ok

    :ok =
      AgentStates.put(
        %{"agent_id" => agent_id, "state" => "idle"},
        owner: self()
      )

    assert_reply push(socket, "stop_agent", %{"version" => "0", "agent_id" => agent_id}),
                 :ok

    assert {:ok, disconnected} =
             AgentStates.disconnect(agent_id, self(), "2026-09-18T00:00:00Z")

    assert get_in(disconnected, ["ext", "disconnect"]) == %{
             "origin" => "runner",
             "reason" => "stop"
           }

    assert_reply push(socket, "stop_agent", %{"agent_id" => "other-host.a"}), :error, %{
      reason: "agent_not_owned"
    }
  end

  describe "register (ADR-0031 persona trust policy)" do
    test "accept-all: persona 関連フィールド無しなら :accept_all として保持" do
      host_id = "lab-pc-accept-all"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref = push(socket, "register", register_payload())

      assert_reply ref, :ok
      assert_broadcast "hosts", %{"hosts" => _}

      entry = HostRegistry.get(host_id)
      assert entry.policy == :accept_all
      assert entry.cwd_allowlist == ["/home/user/proj"]
    end

    test "capability claude is rejected and leaves no host; claude-code keeps engines (ADR-0032 F4a/F4bc)" do
      host_id = "lab-pc-engines"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      engines = [
        %{"id" => "claude-code", "models" => []},
        %{
          "id" => "codex",
          "models" => [%{"value" => "gpt-5.6-sol", "display_name" => "GPT-5.6 Sol"}]
        }
      ]

      for capabilities <- [["claude"], ["claude", "codex"], ["codex", "claude"]] do
        ref =
          push(
            socket,
            "register",
            register_payload(%{"capabilities" => capabilities, "engines" => engines})
          )

        assert_reply ref, :error, %{reason: "invalid_capabilities"}
        assert HostRegistry.get(host_id) == nil
        refute_broadcast "hosts", _
      end

      ref =
        push(
          socket,
          "register",
          register_payload(%{"capabilities" => ["claude-code", "codex"], "engines" => engines})
        )

      assert_reply ref, :ok
      entry = HostRegistry.get(host_id)
      assert entry.capabilities == ["claude-code", "codex"]
      assert entry.engines == engines
    end

    test "register bounds catalog string fields" do
      host_id = "lab-pc-catalog-byte-caps"
      socket = join_runner(host_id)

      shipped =
        register_payload(%{
          "capabilities" => ["claude-code"],
          "engines" => [
            %{
              "id" => "claude-code",
              "models" => [
                %{
                  "value" => "claude-opus-4-6-thinking",
                  "display_name" => "Claude Opus 4.6 Thinking"
                }
              ]
            }
          ]
        })

      assert_reply push(socket, "register", shipped), :ok

      at_limit =
        register_payload(%{
          "capabilities" => [String.duplicate("😀", 16)],
          "engines" => [
            %{
              "id" => String.duplicate("😀", 16),
              "models" => [
                %{
                  "value" => String.duplicate("😀", 64),
                  "display_name" => String.duplicate("😀", 64)
                }
              ]
            }
          ]
        })

      assert_reply push(socket, "register", at_limit), :ok
      accepted_entry = HostRegistry.get(host_id)
      @endpoint.subscribe("agents:lobby")
      at_capability_limit = String.duplicate("😀", 16)
      oversized_capability = String.duplicate("😀", 15) <> "á̂"
      at_engine_id_limit = String.duplicate("😀", 16)
      oversized_engine_id = String.duplicate("😀", 15) <> "á̂"
      at_model_limit = String.duplicate("😀", 64)
      oversized_model = String.duplicate("😀", 63) <> "á̂"

      assert byte_size(at_capability_limit) == 64
      assert byte_size(oversized_capability) == 65
      assert byte_size(at_engine_id_limit) == 64
      assert byte_size(oversized_engine_id) == 65
      assert byte_size(at_model_limit) == 256
      assert byte_size(oversized_model) == 257

      for {reason, oversized} <- [
            {:invalid_capabilities,
             register_payload(%{"capabilities" => [oversized_capability]})},
            {:invalid_engines,
             register_payload(%{
               "engines" => [%{"id" => oversized_engine_id, "models" => []}]
             })},
            {:invalid_engines,
             register_payload(%{
               "engines" => [
                 %{
                   "id" => "codex",
                   "models" => [
                     %{"value" => oversized_model, "display_name" => "Codex"}
                   ]
                 }
               ]
             })},
            {:invalid_engines,
             register_payload(%{
               "engines" => [
                 %{
                   "id" => "codex",
                   "models" => [
                     %{"value" => "gpt-5.6-sol", "display_name" => oversized_model}
                   ]
                 }
               ]
             })}
          ] do
        assert_reply push(socket, "register", oversized), :error, %{reason: actual_reason}
        assert actual_reason == Atom.to_string(reason)
        assert HostRegistry.get(host_id) == accepted_entry
        refute_broadcast "hosts", _
      end
    end

    test "engines の型崩れは invalid_register" do
      host_id = "lab-pc-bad-engines"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{"engines" => [%{"id" => 1}]})
        )

      assert_reply ref, :error, %{reason: "invalid_engines"}
    end

    test "build_revision/build_dirty (issue #218) が保持される" do
      host_id = "lab-pc-build-info"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "build_revision" => "0123456789abcdef0123456789abcdef01234567",
            "build_dirty" => true
          })
        )

      assert_reply ref, :ok
      entry = HostRegistry.get(host_id)
      assert entry.build_revision == "0123456789abcdef0123456789abcdef01234567"
      assert entry.build_dirty == true
    end

    test "release は provenance pair 無しでは受理しない" do
      host_id = "lab-pc-build-version"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "build_version" => "2026.9.0",
            "build_channel" => "release"
          })
        )

      assert_reply ref, :error, %{reason: "invalid_build_info"}
    end

    test "release の矛盾した provenance は invalid_build_info" do
      host_id = "lab-pc-contradictory-build"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "build_revision" => "unknown",
            "build_dirty" => true,
            "build_version" => "2026.9.0",
            "build_channel" => "release"
          })
        )

      assert_reply ref, :error, %{reason: "invalid_build_info"}
    end

    test "build_version/build_channel は revision pair と同時に hosts push へ含まれる" do
      host_id = "lab-pc-build-identity-push"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "build_revision" => "0123456789abcdef0123456789abcdef01234567",
            "build_dirty" => false,
            "build_version" => "2026.9.0",
            "build_channel" => "dev"
          })
        )

      assert_reply ref, :ok
      assert_broadcast "hosts", %{"hosts" => hosts}
      assert hosts[host_id][:build_version] == "2026.9.0"
      assert hosts[host_id][:build_channel] == "dev"
    end

    test "Antigravity CLI version は byte cap で保持し、不正値だけ落として register を通す" do
      host_id = "lab-pc-antigravity-version"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      at_limit = String.duplicate("界", 85) <> "a"
      over_limit = String.duplicate("界", 85) <> "ab"
      assert byte_size(at_limit) == 256
      assert byte_size(over_limit) == 257

      accepted =
        register_payload(%{
          "capabilities" => ["antigravity"],
          "antigravity_cli_version" => at_limit
        })

      assert_reply push(socket, "register", accepted), :ok
      assert_broadcast "hosts", %{"hosts" => hosts}
      assert hosts[host_id][:antigravity_cli_version] == at_limit

      for invalid <- [over_limit, "", 123, "agy\nversion"] do
        payload =
          register_payload(%{
            "capabilities" => ["antigravity"],
            "antigravity_cli_version" => invalid
          })

        assert_reply push(socket, "register", payload), :ok
        assert_broadcast "hosts", %{"hosts" => hosts}
        refute Map.has_key?(hosts[host_id], :antigravity_cli_version)
      end
    end

    test "build_version の型崩れは invalid_build_version" do
      host_id = "lab-pc-bad-build-version"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{"build_version" => "2026.99.0", "build_channel" => "dev"})
        )

      assert_reply ref, :error, %{reason: "invalid_build_version"}
    end

    test "register keeps the six-digit build patch bound" do
      host_id = "lab-pc-build-version-patch-bound"
      socket = join_runner(host_id)

      accepted =
        register_payload(%{
          "build_version" => "2026.9.123456",
          "build_channel" => "dev"
        })

      assert_reply push(socket, "register", accepted), :ok
      assert HostRegistry.get(host_id).build_version == "2026.9.123456"

      rejected =
        register_payload(%{
          "build_version" => "2026.9.1234567",
          "build_channel" => "dev"
        })

      assert_reply push(socket, "register", rejected), :error, %{reason: "invalid_build_version"}
      assert HostRegistry.get(host_id).build_version == "2026.9.123456"
    end

    test "build_channel の型崩れは invalid_build_channel" do
      host_id = "lab-pc-bad-build-channel"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{"build_version" => "2026.9.0", "build_channel" => "main"})
        )

      assert_reply ref, :error, %{reason: "invalid_build_channel"}
    end

    test "build_version のみ提示は incomplete_build_info" do
      host_id = "lab-pc-partial-build-version"
      socket = join_runner(host_id)

      ref = push(socket, "register", register_payload(%{"build_version" => "2026.9.0"}))

      assert_reply ref, :error, %{reason: "incomplete_build_info"}
    end

    test "build_revision/build_dirty 未指定なら nil のまま (pre-#218 runner との互換)" do
      host_id = "lab-pc-no-build-info"
      socket = join_runner(host_id)

      ref = push(socket, "register", register_payload())

      assert_reply ref, :ok
      entry = HostRegistry.get(host_id)
      assert entry.build_revision == nil
      assert entry.build_dirty == nil
    end

    test "build_revision の型崩れは invalid_build_revision" do
      host_id = "lab-pc-bad-build-revision"
      socket = join_runner(host_id)

      # build_dirty must be present too (a valid, well-typed value) so this
      # payload exercises the TYPE-check branch, not the pair-completeness
      # branch below (issue #218 round 2 MF-3, ふじ 差し戻し — a payload
      # with only one of the two keys present is its own distinct
      # incomplete_build_info rejection, tested separately).
      ref =
        push(
          socket,
          "register",
          register_payload(%{"build_revision" => 12345, "build_dirty" => false})
        )

      assert_reply ref, :error, %{reason: "invalid_build_revision"}
    end

    test "build_dirty の型崩れは invalid_build_dirty" do
      host_id = "lab-pc-bad-build-dirty"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "build_revision" => "0123456789abcdef0123456789abcdef01234567",
            "build_dirty" => "yes"
          })
        )

      assert_reply ref, :error, %{reason: "invalid_build_dirty"}
    end

    # issue #218 round 2 MF-3 (ふじ 差し戻し): 型は string でも値域外
    # (40 桁 hex でも "unknown" でもない) は invalid_build_revision —
    # round 1 は is_binary だけを見ており、空文字・短すぎ・16進以外の
    # 文字が素通りしていた。
    test "build_revision が string でも値域外なら invalid_build_revision" do
      host_id = "lab-pc-bad-build-revision-domain"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "build_revision" => "not-a-real-sha",
            "build_dirty" => false
          })
        )

      assert_reply ref, :error, %{reason: "invalid_build_revision"}
    end

    # issue #218 round 2 MF-3: build_revision/build_dirty は「両方省略」
    # または「両方提示」のみが正で、片方だけの提示は register 全体を
    # reject する — round 1 は各フィールドを独立に optional 扱いしており、
    # 非対称な半端な組み合わせを黙って受理していた。
    test "build_revision のみ提示 (build_dirty 無し) は incomplete_build_info" do
      host_id = "lab-pc-partial-build-info-revision"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{"build_revision" => "0123456789abcdef0123456789abcdef01234567"})
        )

      assert_reply ref, :error, %{reason: "incomplete_build_info"}
    end

    test "build_dirty のみ提示 (build_revision 無し) は incomplete_build_info" do
      host_id = "lab-pc-partial-build-info-dirty"
      socket = join_runner(host_id)

      ref = push(socket, "register", register_payload(%{"build_dirty" => true}))

      assert_reply ref, :error, %{reason: "incomplete_build_info"}
    end

    test "build_revision/build_dirty は hosts push (public_entry) に含まれる" do
      host_id = "lab-pc-build-info-push"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "build_revision" => "0123456789abcdef0123456789abcdef01234567",
            "build_dirty" => false
          })
        )

      assert_reply ref, :ok

      # assert_broadcast intercepts the raw Elixir term BEFORE JSON encoding
      # (that happens later at the actual socket send), so public_entry's
      # atom keys are still atoms here — not yet stringified.
      assert_broadcast "hosts", %{"hosts" => hosts}
      assert hosts[host_id][:build_revision] == "0123456789abcdef0123456789abcdef01234567"
      assert hosts[host_id][:build_dirty] == false
    end

    test "allowlist: allowed_personas が MapSet として保持される" do
      host_id = "lab-pc-allow"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{"allowed_personas" => ["ao", "kuroe"]})
        )

      assert_reply ref, :ok
      entry = HostRegistry.get(host_id)
      assert entry.policy == {:allowlist, MapSet.new(["ao", "kuroe"])}
    end

    test "blocklist: blocked_personas が MapSet として保持される" do
      host_id = "lab-pc-block"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{"blocked_personas" => ["fuji"]})
        )

      assert_reply ref, :ok
      entry = HostRegistry.get(host_id)
      assert entry.policy == {:blocklist, MapSet.new(["fuji"])}
    end

    test "allowed_personas と blocked_personas 同時指定は invalid_register" do
      socket = join_runner("lab-pc-both")

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "allowed_personas" => ["ao"],
            "blocked_personas" => ["fuji"]
          })
        )

      assert_reply ref, :error, %{reason: "both_persona_policies"}
      refute HostRegistry.get("lab-pc-both")
    end

    test "legacy personas + 新フィールド同時は invalid_register" do
      socket = join_runner("lab-pc-mix")

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "personas" => [%{"id" => "ao"}],
            "allowed_personas" => ["ao"]
          })
        )

      assert_reply ref, :error, %{reason: "legacy_and_new_persona_policy"}
      refute HostRegistry.get("lab-pc-mix")
    end

    test "legacy personas は allowlist として受理される (deprecation)" do
      host_id = "lab-pc-legacy"
      socket = join_runner(host_id)

      ref =
        push(
          socket,
          "register",
          register_payload(%{
            "personas" => [
              %{"id" => "mio", "name" => "澪", "sprite_set" => "mio"}
            ]
          })
        )

      assert_reply ref, :ok
      entry = HostRegistry.get(host_id)
      # id のみを取り、name/sprite_set は server SoT に委ねる
      assert entry.policy == {:allowlist, MapSet.new(["mio"])}
    end

    test "型不正 (allowed_personas が文字列でない) は invalid_persona_id" do
      socket = join_runner("lab-pc-badtype")

      ref =
        push(
          socket,
          "register",
          register_payload(%{"allowed_personas" => [123]})
        )

      assert_reply ref, :error, %{reason: "invalid_persona_id"}
    end

    test "cwd_allowlist の型不正は invalid_register" do
      socket = join_runner("lab-pc-badcwd")

      ref = push(socket, "register", %{"cwd_allowlist" => "x"})
      assert_reply ref, :error, %{reason: "invalid_register"}

      refute HostRegistry.get("lab-pc-badcwd")
    end
  end

  describe "heartbeat" do
    test "heartbeat は last_heartbeat を更新する" do
      host_id = "lab-pc-hb"
      socket = join_runner(host_id)

      ref = push(socket, "register", register_payload())
      assert_reply ref, :ok
      before = HostRegistry.get(host_id).last_heartbeat

      Process.sleep(10)
      ref = push(socket, "heartbeat", %{})
      assert_reply ref, :ok

      assert HostRegistry.get(host_id).last_heartbeat >= before
    end
  end

  describe "runner → operator の転送" do
    test "sessions は host_id を付与して runner_sessions として agents:lobby へ転送する" do
      host_id = "lab-pc-sess"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(socket, "sessions", %{
          "cwd" => "/home/user/proj",
          "sessions" => [%{"session_id" => "s1"}]
        })

      assert_reply ref, :ok

      assert_broadcast "runner_sessions", %{
        "host_id" => ^host_id,
        "cwd" => "/home/user/proj",
        "sessions" => [%{"session_id" => "s1"}]
      }
    end

    test "relays a truncated list at the limit but rejects one extra byte" do
      host = "outage-host"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host)
      id = String.duplicate("0", 36)
      row = %{"session_id" => id, "mtime" => "1970-01-01T00:00:00.000Z"}

      report = %{
        "version" => "0",
        "host_id" => host,
        "engine" => "claude-code",
        "cwd" => "/日" <> String.duplicate("x", 101),
        "sessions" => List.duplicate(row, 653),
        "truncated" => true
      }

      assert :erlang.external_size(report) == 65_536
      assert_reply push(socket, "sessions", report), :ok
      assert_broadcast "runner_sessions", ^report
      over = Map.update!(report, "cwd", &(&1 <> "x"))
      ref = push(socket, "sessions", over)
      assert_reply ref, :error, %{reason: "payload_too_large"}
    end

    test "spawn_result は host_id を付与して agents:lobby へ転送する" do
      host_id = "lab-pc-spawn"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(socket, "spawn_result", %{
          "agent_id" => "lab-pc-spawn.a",
          "ok" => false,
          "reason" => "already_running"
        })

      assert_reply ref, :ok

      assert_broadcast "spawn_result", %{
        "host_id" => ^host_id,
        "agent_id" => "lab-pc-spawn.a",
        "ok" => false,
        "reason" => "already_running"
      }
    end

    test "spawn_result の host spoof と malformed shape は ack するが転送も mutation もしない" do
      @endpoint.subscribe("agents:lobby")
      socket = join_runner("lab-pc-spawn-guard")

      ref =
        push(socket, "spawn_result", %{
          "agent_id" => "other-host.a",
          "ok" => false,
          "request_id" => "stale"
        })

      assert_reply ref, :ok
      refute_broadcast "spawn_result", _

      ref = push(socket, "spawn_result", %{"agent_id" => "lab-pc-spawn-guard.a", "ok" => "false"})
      assert_reply ref, :ok
      refute_broadcast "spawn_result", _
    end

    test "oversized spawn_result は最初に ack され、broadcast も pending mutation もしない" do
      host_id = "lab-pc-spawn-size"
      agent_id = host_id <> ".a"
      @endpoint.subscribe("agents:lobby")

      :ok =
        KaoiroServer.AgentActivity.begin_transition(
          agent_id,
          "size-pending",
          :spawn,
          "2026-07-28T00:00:00Z"
        )

      socket = join_runner(host_id)

      ref =
        push(socket, "spawn_result", %{
          "agent_id" => agent_id,
          "ok" => false,
          "request_id" => "size-pending",
          "padding" => String.duplicate("x", 66_000)
        })

      assert_reply ref, :ok
      refute_broadcast "spawn_result", _

      assert :activated =
               KaoiroServer.AgentActivity.activate_or_rebind(agent_id, self(), "size-pending")
    end

    test "spawn_result ok=true は matching request_id でも Activity を activate しない" do
      host_id = "lab-pc-spawn-ok"
      agent_id = host_id <> ".a"

      :ok =
        KaoiroServer.AgentActivity.begin_transition(
          agent_id,
          "p1",
          :spawn,
          "2026-07-28T00:00:00Z"
        )

      socket = join_runner(host_id)

      ref =
        push(socket, "spawn_result", %{"agent_id" => agent_id, "ok" => true, "request_id" => "p1"})

      assert_reply ref, :ok
      # A following matching join is still the only activation signal.
      assert :activated = KaoiroServer.AgentActivity.activate_or_rebind(agent_id, self(), "p1")
    end

    test "spawn_result failure は matching pending だけ abort し、absent/mismatch は保持する" do
      host_id = "lab-pc-spawn-fail-cas"
      agent_id = host_id <> ".a"

      :ok =
        KaoiroServer.AgentActivity.begin_transition(
          agent_id,
          "p1",
          :spawn,
          "2026-07-28T00:00:00Z"
        )

      socket = join_runner(host_id)

      ref = push(socket, "spawn_result", %{"agent_id" => agent_id, "ok" => false})
      assert_reply ref, :ok
      assert :activated = KaoiroServer.AgentActivity.activate_or_rebind(agent_id, self(), "p1")

      :ok = KaoiroServer.AgentActivity.delete(agent_id)

      :ok =
        KaoiroServer.AgentActivity.begin_transition(
          agent_id,
          "p2",
          :spawn,
          "2026-07-28T00:00:01Z"
        )

      ref =
        push(socket, "spawn_result", %{
          "agent_id" => agent_id,
          "ok" => false,
          "request_id" => "other"
        })

      assert_reply ref, :ok
      assert :activated = KaoiroServer.AgentActivity.activate_or_rebind(agent_id, self(), "p2")

      :ok = KaoiroServer.AgentActivity.delete(agent_id)

      :ok =
        KaoiroServer.AgentActivity.begin_transition(
          agent_id,
          "p3",
          :spawn,
          "2026-07-28T00:00:02Z"
        )

      ref =
        push(socket, "spawn_result", %{
          "agent_id" => agent_id,
          "ok" => false,
          "request_id" => "p3"
        })

      assert_reply ref, :ok
      assert KaoiroServer.AgentActivity.get(agent_id) == nil
    end

    test "catalog_result は host_id を付与して agents:lobby へ転送する (Option E, ADR-0039)" do
      host_id = "lab-pc-catalog"
      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(socket, "catalog_result", %{
          "engine" => "claude-code",
          "request_id" => "req-cat-1",
          "ok" => true,
          "models_count" => 6
        })

      assert_reply ref, :ok

      assert_broadcast "catalog_result", %{
        "host_id" => ^host_id,
        "engine" => "claude-code",
        "request_id" => "req-cat-1",
        "ok" => true,
        "models_count" => 6
      }
    end
  end

  # phase-17 chunk β (17-4): session_reset_result relay through
  # SessionResets.resolve/6 → agents:lobby broadcasts.
  describe "session_reset_result (ADR-0036 F7, phase-17 17-4)" do
    defp acquire_reset_lock(agent_id, prev_sid) do
      # Seed AgentStates so the channel-side path is consistent even
      # though we bypass agents_channel here; the SessionResets store
      # decides on its own.
      :ok =
        KaoiroServer.AgentStates.put(%{
          "version" => "0",
          "agent_id" => agent_id,
          "ts" => "2026-07-12T00:00:00Z",
          "type" => "state_change",
          "state" => "idle",
          "session_id" => prev_sid
        })

      {:ok, request_id, _} =
        KaoiroServer.SessionResets.check_and_acquire(
          agent_id,
          "new",
          "idle",
          prev_sid
        )

      request_id
    end

    test "ok=true は :awaiting_connect に移行 (completed broadcast はまだ、confirm_connection で発火)" do
      # ADR-0036 F2 two-phase: runner ok=true は spawn 成功の中間報告。
      # completed は fresh wrapper の channel join (confirm_connection) で発火。
      host_id = "lab-pc-reset-ok"
      agent_id = "lab-pc-reset-ok.a"
      request_id = acquire_reset_lock(agent_id, "sess-old")

      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => agent_id,
          "request_id" => request_id,
          "mode" => "new",
          "ok" => true,
          "to_session_id" => "sess-new"
        })

      assert_reply ref, :ok

      # completed broadcast は未発火 (lock は :awaiting_connect のまま)。
      refute_broadcast "session_reset_completed", _

      assert KaoiroServer.SessionResets.pending?(agent_id)

      # confirm_connection (wrapper join 相当) で completed 発火。
      # Claude 側で init が到達した後の session_id を明示的に渡す想定。
      :legacy_absent = KaoiroServer.SessionResets.confirm_connection(agent_id, "sess-new-init")

      assert_broadcast "session_reset_completed", %{
        "agent_id" => ^agent_id,
        "mode" => "new",
        "request_id" => ^request_id,
        "previous_session_id" => "sess-old",
        "to_session_id" => "sess-new-init"
      }

      refute KaoiroServer.SessionResets.pending?(agent_id)
      _ = KaoiroServer.SessionResets.delete(agent_id)
    end

    test "ok=true + to_session_id=nil (Codex lazy 採番) は confirm 時 nil のまま completed" do
      # runner が nil で報告 → 次の confirm_connection で joining session_id
      # が渡らなければ lock 側 (nil) がそのまま completed に載る。Codex の
      # lazy 採番はこの経路: init state_change には thread ID なし、後の
      # envelope で session_id が確定して SessionPointers.record 経由で patch。
      host_id = "lab-pc-reset-lazy"
      agent_id = "lab-pc-reset-lazy.a"
      request_id = acquire_reset_lock(agent_id, "sess-old-codex")

      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => agent_id,
          "request_id" => request_id,
          "mode" => "new",
          "ok" => true,
          "to_session_id" => nil
        })

      assert_reply ref, :ok
      refute_broadcast "session_reset_completed", _

      :legacy_absent = KaoiroServer.SessionResets.confirm_connection(agent_id, nil)

      assert_broadcast "session_reset_completed",
                       %{"agent_id" => ^agent_id, "to_session_id" => nil}

      _ = KaoiroServer.SessionResets.delete(agent_id)
    end

    test "runner timeout reaches the surviving wrapper with the reset request ID" do
      host = "reset-timeout"
      agent = host <> ".agent"
      request = acquire_reset_lock(agent, "previous")
      on_exit(fn -> KaoiroServer.SessionResets.cancel(agent, request) end)
      topic = "wrapper:" <> agent
      @endpoint.subscribe(topic)
      socket = join_runner(host)

      ref =
        push(socket, "session_reset_result", %{
          "version" => "0",
          "agent_id" => agent,
          "request_id" => request,
          "mode" => "new",
          "ok" => false,
          "reason" => "timeout"
        })

      assert_reply ref, :ok

      assert_receive %Phoenix.Socket.Broadcast{
        topic: ^topic,
        event: "session_reset_failed",
        payload: %{"version" => "0", "request_id" => ^request, "reason" => "timeout"}
      }
    end

    test "ok=false + closed vocab reason は failed broadcast" do
      host_id = "lab-pc-reset-fail"
      agent_id = "lab-pc-reset-fail.a"
      request_id = acquire_reset_lock(agent_id, "sess-old-fail")
      :ok = KaoiroServer.PlannedDisconnects.begin(agent_id, request_id, :reset)
      {:planned, _} = KaoiroServer.PlannedDisconnects.disconnect(agent_id)

      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => agent_id,
          "request_id" => request_id,
          "mode" => "new",
          "ok" => false,
          "reason" => "spawn_failed"
        })

      assert_reply ref, :ok

      assert_broadcast "session_reset_failed", %{
        "agent_id" => ^agent_id,
        "mode" => "new",
        "request_id" => ^request_id,
        "reason" => "spawn_failed"
      }

      refute KaoiroServer.SessionResets.pending?(agent_id)
      # spawn_failed means the rollback wrapper DID launch. The reset failure
      # is terminal, but peer connectivity stays pending until that wrapper
      # proves the same request_id on join (issue #248).
      assert %{
               transition_id: ^request_id,
               kind: :reset,
               phase: :disconnected
             } = KaoiroServer.PlannedDisconnects.get(agent_id)

      _ = KaoiroServer.SessionResets.delete(agent_id)
    end

    for reason <- ["engine_auth_invalid", "engine_auth_unsupported"] do
      test "resolves reset refused for #{reason}" do
        reason = unquote(reason)
        host = "test-reset-auth"
        agent = host <> ".agent"
        request = acquire_reset_lock(agent, "previous")
        on_exit(fn -> KaoiroServer.SessionResets.cancel(agent, request) end)
        @endpoint.subscribe("agents:lobby")
        socket = join_runner(host)

        ref =
          push(socket, "session_reset_result", %{
            "agent_id" => agent,
            "request_id" => request,
            "mode" => "new",
            "ok" => false,
            "reason" => reason
          })

        assert_reply ref, :ok

        assert_broadcast "session_reset_failed", %{
          "agent_id" => ^agent,
          "request_id" => ^request,
          "reason" => ^reason
        }

        refute KaoiroServer.SessionResets.pending?(agent)
      end
    end

    # issue #397: permission_ceiling_conflict relays a structured per-axis
    # detail (never surfaced as the generic spawn_failed) through to the
    # session_reset_failed broadcast operators see.
    test "ok=false + permission_ceiling_conflict は detail 付きで failed broadcast" do
      host_id = "lab-pc-reset-ceiling"
      agent_id = "lab-pc-reset-ceiling.a"
      request_id = acquire_reset_lock(agent_id, "sess-old-ceiling")

      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ceiling_conflict = [
        %{"axis" => "approval", "current" => "never", "ceiling" => "local"}
      ]

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => agent_id,
          "request_id" => request_id,
          "mode" => "new",
          "ok" => false,
          "reason" => "permission_ceiling_conflict",
          "ceiling_conflict" => ceiling_conflict
        })

      assert_reply ref, :ok

      assert_broadcast "session_reset_failed", %{
        "agent_id" => ^agent_id,
        "mode" => "new",
        "request_id" => ^request_id,
        "reason" => "permission_ceiling_conflict",
        "ceiling_conflict" => ^ceiling_conflict
      }

      refute KaoiroServer.SessionResets.pending?(agent_id)
      _ = KaoiroServer.SessionResets.delete(agent_id)
    end

    # issue #397 self-review round-1 nit: this reply is discarded (never
    # reaches SessionResets.resolve), so the pending reset lock simply times
    # out and the operator only sees "timeout" -- fail-closed as designed,
    # but a warning here is the only place the actual malformed detail is
    # still diagnosable.
    test "ceiling_conflict の axis が閉集合外なら invalid_ceiling_conflict、拒否理由が warning ログに残る" do
      host_id = "lab-pc-reset-ceiling-badaxis"
      socket = join_runner(host_id)

      log =
        capture_log(fn ->
          ref =
            push(socket, "session_reset_result", %{
              "agent_id" => "a.x",
              "request_id" => "rs_x",
              "mode" => "new",
              "ok" => false,
              "reason" => "permission_ceiling_conflict",
              "ceiling_conflict" => [
                %{"axis" => "permission_mode", "current" => "auto", "ceiling" => "never"}
              ]
            })

          assert_reply ref, :error, %{reason: "invalid_ceiling_conflict"}
        end)

      assert log =~ "invalid_ceiling_conflict"
      assert log =~ "claimed_agent_id=\"a.x\""
      assert log =~ "permission_mode"
    end

    test "ceiling_conflict の current/ceiling が axis の値域外なら invalid_ceiling_conflict" do
      host_id = "lab-pc-reset-ceiling-badvalue"
      socket = join_runner(host_id)

      capture_log(fn ->
        ref =
          push(socket, "session_reset_result", %{
            "agent_id" => "a.x",
            "request_id" => "rs_x",
            "mode" => "new",
            "ok" => false,
            "reason" => "permission_ceiling_conflict",
            "ceiling_conflict" => [
              %{"axis" => "network_access", "current" => "true", "ceiling" => false}
            ]
          })

        assert_reply ref, :error, %{reason: "invalid_ceiling_conflict"}
      end)
    end

    # self-review round 1 finding (QUALITY, issue #397): ceiling_conflict must
    # not ride along with an unrelated reason -- otherwise a misbehaving
    # runner could pair a well-formed detail with e.g. spawn_failed and the
    # dashboard would render a confusing axis-narrowing hint for it.
    test "ceiling_conflict と無関係な reason の組み合わせは invalid_ceiling_conflict" do
      host_id = "lab-pc-reset-ceiling-wrongreason"
      socket = join_runner(host_id)

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => "a.x",
          "request_id" => "rs_x",
          "mode" => "new",
          "ok" => false,
          "reason" => "spawn_failed",
          "ceiling_conflict" => [
            %{"axis" => "network_access", "current" => true, "ceiling" => false}
          ]
        })

      assert_reply ref, :error, %{reason: "invalid_ceiling_conflict"}
    end

    test "rollback_failed は matching planned intent を閉じる" do
      host_id = "lab-pc-reset-rollback-fail"
      agent_id = host_id <> ".a"
      request_id = acquire_reset_lock(agent_id, "sess-old-fail")
      :ok = KaoiroServer.PlannedDisconnects.begin(agent_id, request_id, :reset)
      {:planned, _} = KaoiroServer.PlannedDisconnects.disconnect(agent_id)

      socket = join_runner(host_id)

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => agent_id,
          "request_id" => request_id,
          "mode" => "new",
          "ok" => false,
          "reason" => "rollback_failed"
        })

      assert_reply ref, :ok
      _ = :sys.get_state(KaoiroServer.SessionResets)
      refute KaoiroServer.PlannedDisconnects.active?(agent_id)
    end

    test "unknown vocab reason は invalid_reason" do
      host_id = "lab-pc-reset-badreason"
      socket = join_runner(host_id)

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => "a.x",
          "request_id" => "rs_x",
          "ok" => false,
          "reason" => "not-in-vocab"
        })

      assert_reply ref, :error, %{reason: "invalid_reason"}
    end

    test "malformed payload は invalid_payload" do
      host_id = "lab-pc-reset-malformed"
      socket = join_runner(host_id)

      ref = push(socket, "session_reset_result", %{"agent_id" => "a.x"})
      assert_reply ref, :error, %{reason: "invalid_payload"}
    end

    test "他 host の agent_id を name-spoof した result は agent_not_owned で reject" do
      # ADR-0024 D3 の host binding: agent_id は "<host_id>.<rand>" 形式で
      # allocation されるので、他 host が echo した agent_id は SessionResets
      # の副作用 (lock release + detach) に到達させない。
      host_id = "lab-pc-reset-crosshost"
      socket = join_runner(host_id)

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => "lab-pc-other-host.a",
          "request_id" => "rs_x",
          "mode" => "new",
          "ok" => true,
          "to_session_id" => "sess"
        })

      assert_reply ref, :error, %{reason: "agent_not_owned"}
    end

    test "nested-prefix spoof (host_id が . 含み) も agent_not_owned で reject" do
      # host_id / agent_id は同 charset ([A-Za-z0-9._-]) で dot を含める。
      # 正当な allocation は agent_id="alpha.beta.<rand>" → true owner
      # "alpha.beta"。runner が host_id="alpha" で認証を通していても
      # このペアを spoof すべきでない (単純な starts_with? だと通ってしまう)。
      # AgentId.host_id_from/1 の逆演算で防ぐ regression。
      socket = join_runner("alpha")

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => "alpha.beta.xyz",
          "request_id" => "rs_nest",
          "mode" => "new",
          "ok" => true,
          "to_session_id" => "sess"
        })

      assert_reply ref, :error, %{reason: "agent_not_owned"}
    end

    test "stale request_id は silent drop (broadcast なし)" do
      host_id = "lab-pc-reset-stale"
      agent_id = "lab-pc-reset-stale.a"
      _real_rid = acquire_reset_lock(agent_id, "sess")

      @endpoint.subscribe("agents:lobby")
      socket = join_runner(host_id)

      ref =
        push(socket, "session_reset_result", %{
          "agent_id" => agent_id,
          "request_id" => "rs_ghost",
          "mode" => "new",
          "ok" => true,
          "to_session_id" => "sess-new"
        })

      assert_reply ref, :ok

      refute_broadcast "session_reset_completed", _
      refute_broadcast "session_reset_failed", _

      _ = KaoiroServer.SessionResets.delete(agent_id)
    end
  end

  describe "切断時のホスト削除" do
    test "channel 終了でホストエントリを drop する" do
      host_id = "lab-pc-disc"
      socket = join_runner(host_id)

      ref = push(socket, "register", register_payload())
      assert_reply ref, :ok
      assert HostRegistry.get(host_id)

      Process.unlink(socket.channel_pid)
      :ok = close(socket)

      # close/1 returns once terminate has run; the entry is gone.
      assert HostRegistry.get(host_id) == nil
    end
  end

  defp join_with_token(host_id, token) do
    KaoiroServerWeb.RunnerSocket
    |> socket(nil, %{runner_token: token})
    |> subscribe_and_join(
      KaoiroServerWeb.RunnerChannel,
      "runner:" <> host_id
    )
  end

  describe "runner token 認証 (ADR-0023)" do
    setup do
      Application.put_env(:kaoiro_server, :runner_tokens, "lab-pc-1:tok-1")
      on_exit(fn -> Application.delete_env(:kaoiro_server, :runner_tokens) end)
    end

    test "正しいトークンで join できる" do
      assert {:ok, _reply, _socket} = join_with_token("lab-pc-1", "tok-1")
    end

    test "不一致・欠落トークンは join を拒否する" do
      assert {:error, %{reason: "unauthorized"}} = join_with_token("lab-pc-1", "wrong")
      assert {:error, %{reason: "unauthorized"}} = join_with_token("lab-pc-1", nil)
      assert {:error, %{reason: "unauthorized"}} = join_with_token("lab-pc-unlisted", "tok-1")
    end
  end

  describe "host_id 文字種ガード" do
    test "不正な文字種の host_id は join を拒否する" do
      for bad <- ["bad*host", "with#hash", "a/b/c", "has space"] do
        assert {:error, %{reason: "invalid_host_id"}} =
                 KaoiroServerWeb.RunnerSocket
                 |> socket(nil, %{})
                 |> subscribe_and_join(
                   KaoiroServerWeb.RunnerChannel,
                   "runner:" <> bad
                 )
      end
    end
  end
end
