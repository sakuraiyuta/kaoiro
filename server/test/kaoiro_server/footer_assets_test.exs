defmodule KaoiroServer.FooterAssetsTest do
  # Mutates the :footer_dir config and the FooterAssets owner's state.
  use ExUnit.Case, async: false

  import ExUnit.CaptureLog

  alias KaoiroServer.FooterAssets
  alias KaoiroServer.PersonaAssets
  alias KaoiroServer.TestTimeouts

  setup do
    original = Application.get_env(:kaoiro_server, :footer_dir)

    on_exit(fn ->
      if original == nil do
        Application.delete_env(:kaoiro_server, :footer_dir)
      else
        Application.put_env(:kaoiro_server, :footer_dir, original)
      end

      # Also resets the last-known-good state: an unset dir resolves both
      # layers as "missing", i.e. positively determined as absent.
      FooterAssets.rebuild()
    end)

    :ok
  end

  defp use_footer_dir(dir) do
    Application.put_env(:kaoiro_server, :footer_dir, dir)
    :ok = FooterAssets.rebuild()
  end

  defp write_footer(dir, name, content) do
    File.write!(Path.join(dir, name), content)
  end

  test "built-in default carries the peer-routing contract (ADR-0038)" do
    footer = FooterAssets.built_in_system_footer()
    assert footer =~ "list_agents"
    # issue #1440: the caller's own row is never a candidate.
    assert footer =~ "Resolve it with list_agents first, leaving out your own row (`self: true`)."
    assert footer =~ "kaoiro peer"
    assert footer =~ "do not create an internal sub-agent with the same name"
    assert footer =~ "role name"
    assert footer =~ "list all available tools"
    assert footer =~ "Do not put `#` at the start of a line in a message"
    assert footer =~ "Write issue references with a word in front, such as `issue #NNN`"
    # trim 済み (F6) — priv ファイル末尾の改行は実効値に載らない。
    refute String.ends_with?(footer, "\n")
  end

  # issue 1092: using the engine's own sub-agents is left to the agent; only the
  # role-name rule and the proper-name routing stay.
  test "built-in default leaves engine-native sub-agents to the agent's discretion" do
    footer = FooterAssets.built_in_system_footer()
    assert footer =~ "You may use your engine's own sub-agent and workflow features"
    assert footer =~ "at your own discretion"
    assert footer =~ "always give an internal sub-agent a role name, never a persona name"
    refute footer =~ "only when explicitly instructed"
  end

  # issue 1166: the built-in default is written in English throughout.
  test "built-in default contains no Japanese characters" do
    footer = FooterAssets.built_in_system_footer()
    refute footer =~ ~r/[\x{3000}-\x{30FF}\x{3400}-\x{9FFF}\x{FF00}-\x{FFEF}]/u
  end

  # issue 482: every agent is told when and how to write its status line. The
  # tool description in the wrapper carries the same points in English.
  test "built-in default tells agents how to write the status line (set_status_line)" do
    footer = FooterAssets.built_in_system_footer()
    assert footer =~ "Keep your work state at the start"
    assert footer =~ "when your work state changes"
    assert footer =~ "`set_status_line`"
    assert footer =~ "markdown"
    assert footer =~ "<token> | <target, as an issue link>"
    assert footer =~ "<director name or none>"
    assert footer =~ "next: <next action>"
    assert footer =~ "`IDLE` no assignment and free to take work"
    assert footer =~ "`WORKING` progressing on an assignment"
    assert footer =~ "`WAITING: <what>` holding an assignment"
    assert footer =~ "`BLOCKED: <reason>` unable to proceed until someone acts"
    assert footer =~ "`DONE: <result>` result returned, assignment not closed yet"
    assert footer =~ "`COORDINATING` directing delegated work"
    assert footer =~ "16,384 bytes of UTF-8"
    assert footer =~ "Do not write secrets, credentials or personal information"
    refute footer =~ "clear it with an empty string"
  end

  # issues 2143 and 2206: every agent is told to report milestones, when a panel
  # fits and when to keep a work table.
  # The whole paragraph is pinned with its place, right after the status line.
  test "built-in footer asks for milestone reports after the status line paragraph" do
    expected =
      "When your assignment takes several steps, report its milestones to " <>
        "the operator with `report_state`, with or without a director: when " <>
        "you reach one, when the remaining steps change and when you return " <>
        "the result, not on every turn. Call `sheet_target` first, and omit " <>
        "`next` if the first line of your status line says it. If these two " <>
        "tools are missing after the check above, the status line is enough. " <>
        "If `put_panel` is available, use it for a marked comparison or " <>
        "detailed steps that are hard to follow in chat, only if " <>
        "`sheet_target` with `include_panel: true` returns `drawn: true`; " <>
        "give the conclusion in chat too. If the `put_panel` description lists " <>
        "`stages` and `sheet_target` returns `drawn: true` as above, also make " <>
        "a work table in your panel when you assign work to two or more peers. " <>
        "Until that work ends, keep it beside any comparison and update it " <>
        "only when a stage, a stop or an assignee changes. Never make it from " <>
        "`columns`. Replace the report or panel of your current assignment " <>
        "when it no longer holds."

    paragraphs = String.split(FooterAssets.built_in_system_footer(), "\n\n")

    following =
      paragraphs
      |> Enum.drop_while(&(not String.starts_with?(&1, "Keep your work state")))
      |> Enum.drop(1)

    assert [^expected, "When the operator needs to act" <> _ | _] = following
  end

  # issue 1369: every agent is told to raise an action-needed marker when it
  # needs the operator, and to withdraw it itself.
  test "built-in footer tells agents to raise and withdraw action-needed markers" do
    footer = FooterAssets.built_in_system_footer()
    assert footer =~ "`raise_action_needed`"
    assert footer =~ "`withdraw_action_needed`"
    assert footer =~ "within 512 UTF-8 bytes"
    assert footer =~ "Keep the returned ID"
    assert footer =~ "an operator reply never clears it"
    refute footer =~ "reply may clear it"
    assert footer =~ "Do not raise a marker for a permission prompt or a question dialog"
    assert footer =~ "At most 3 markers can be open per agent"
  end

  test "built-in footer states owner-aware Codex steering and its waiting-root budget" do
    footer = FooterAssets.built_in_system_footer()
    assert footer =~ "sender's running request"
    assert footer =~ "even in the same conversation"
    assert footer =~ "A root of the same sender already dispatched for another turn"
    assert footer =~ "While host-queue peer roots wait"
    assert footer =~ "at most 2 IA writes overtake per turn (3 IA overall)"
    assert footer =~ "Ordinary messages follow; replies may need stale-basis recovery"
    assert footer =~ "Interruption stays operator-only"
  end

  test "KAOIRO_FOOTER_DIR 未設定ならファイル優先は無効" do
    Application.delete_env(:kaoiro_server, :footer_dir)
    :ok = FooterAssets.rebuild()

    assert FooterAssets.snapshot() == %{
             system: FooterAssets.built_in_system_footer(),
             user: nil
           }
  end

  @tag :tmp_dir
  test "system-footer.md は内蔵デフォルトを完全に置き換える", %{tmp_dir: tmp} do
    write_footer(tmp, "system-footer.md", "置き換えた規約")
    use_footer_dir(tmp)

    assert FooterAssets.snapshot() == %{system: "置き換えた規約", user: nil}
  end

  @tag :tmp_dir
  test "user-footer.md は system の後ろに載り、system は内蔵のまま", %{tmp_dir: tmp} do
    write_footer(tmp, "user-footer.md", "運用ルール")
    use_footer_dir(tmp)

    assert FooterAssets.snapshot() == %{
             system: FooterAssets.built_in_system_footer(),
             user: "運用ルール"
           }
  end

  @tag :tmp_dir
  test "欠落・空はどちらも縮退する (system→内蔵 / user→なし)", %{tmp_dir: tmp} do
    # 欠落。
    use_footer_dir(tmp)
    assert %{system: built_in, user: nil} = FooterAssets.snapshot()
    assert built_in == FooterAssets.built_in_system_footer()

    # 空 (trim 後に空文字列) も同じ縮退。
    write_footer(tmp, "system-footer.md", "  \n\t\n")
    write_footer(tmp, "user-footer.md", "")
    :ok = FooterAssets.rebuild()

    assert FooterAssets.snapshot() == %{
             system: FooterAssets.built_in_system_footer(),
             user: nil
           }
  end

  @tag :tmp_dir
  test "BOM 除去 → CRLF→LF → trim が実効値になる", %{tmp_dir: tmp} do
    write_footer(tmp, "system-footer.md", "\uFEFF\r\n一行目\r\n二行目\r\n\r\n")
    use_footer_dir(tmp)

    assert FooterAssets.snapshot().system == "一行目\n二行目"
  end

  @tag :tmp_dir
  test "invalid UTF-8 は read_error で、LKG が無ければ縮退 + warn", %{tmp_dir: tmp} do
    # 先に空 dir で rebuild し、LKG を「ファイルなし」と確定させる。
    use_footer_dir(tmp)

    File.write!(Path.join(tmp, "system-footer.md"), <<0xFF, 0xFE, 0x41>>)

    log = capture_log(fn -> :ok = FooterAssets.rebuild() end)

    assert FooterAssets.snapshot().system == FooterAssets.built_in_system_footer()
    assert log =~ "footer read error: #{Path.join(Path.expand(tmp), "system-footer.md")}"
    assert log =~ "not valid UTF-8"
  end

  @tag :tmp_dir
  test "稼働中の read_error は直前の正常値 (LKG) を維持する", %{tmp_dir: tmp} do
    write_footer(tmp, "system-footer.md", "正常に読めた規約")
    use_footer_dir(tmp)
    assert FooterAssets.snapshot().system == "正常に読めた規約"

    # atomic save の途中のような一時的な破損。
    File.write!(Path.join(tmp, "system-footer.md"), <<0xFF>>)
    log = capture_log(fn -> :ok = FooterAssets.rebuild() end)

    assert FooterAssets.snapshot().system == "正常に読めた規約"
    assert log =~ "footer read error"

    # 復旧すればまたファイル値に戻る。
    write_footer(tmp, "system-footer.md", "復旧した規約")
    :ok = FooterAssets.rebuild()
    assert FooterAssets.snapshot().system == "復旧した規約"
  end

  # ふじ S1 (2026-08-03): LKG が GenServer state だと owner の crash-restart
  # で「一度も読めていない」状態へ落ち、直後の read_error が内蔵へ縮退して
  # しまう。persistent_term 保持なので restart を跨いで維持されること。
  @tag :tmp_dir
  test "owner が restart しても LKG は維持される", %{tmp_dir: tmp} do
    write_footer(tmp, "system-footer.md", "restart を跨ぐ規約")
    use_footer_dir(tmp)
    assert FooterAssets.snapshot().system == "restart を跨ぐ規約"

    File.write!(Path.join(tmp, "system-footer.md"), <<0xFF>>)
    capture_log(fn -> :ok = FooterAssets.rebuild() end)
    assert FooterAssets.snapshot().system == "restart を跨ぐ規約"

    # 再起動後の init が publish したものだけを見るため、restart 前の
    # state を消しておく… のではなく snapshot だけ落とす。state ごと消すと
    # LKG も消えて、この test が検証したい当のものが失われる。
    state = :persistent_term.get({FooterAssets, :state})
    :persistent_term.put({FooterAssets, :state}, %{state | snapshot: nil})

    capture_log(fn -> restart_owner() end)

    assert FooterAssets.snapshot().system == "restart を跨ぐ規約",
           "restart 後に LKG を失って内蔵へ縮退している"
  end

  defp restart_owner do
    pid = Process.whereis(FooterAssets)
    ref = Process.monitor(pid)
    :ok = GenServer.stop(FooterAssets)
    assert_receive {:DOWN, ^ref, :process, ^pid, _}, TestTimeouts.supervised_restart()

    # `GenServer.stop/1` returns only after the process is gone, so the
    # supervisor's exit signal is already queued; this synchronous call
    # lands behind it and therefore behind the restart.
    _ = Supervisor.which_children(KaoiroServer.Supervisor)

    # `:gen` registers the name BEFORE calling init/1, so a live pid does
    # not mean init/1 finished. A system message does: it queues behind
    # init/1 and is only answered once the process is in its loop.
    _ = :sys.get_state(FooterAssets)
    :ok
  end

  @tag :tmp_dir
  test "削除は LKG で蘇らず内蔵へ縮退する", %{tmp_dir: tmp} do
    write_footer(tmp, "system-footer.md", "消される規約")
    use_footer_dir(tmp)
    assert FooterAssets.snapshot().system == "消される規約"

    File.rm!(Path.join(tmp, "system-footer.md"))
    :ok = FooterAssets.rebuild()

    assert FooterAssets.snapshot().system == FooterAssets.built_in_system_footer()
  end

  @tag :tmp_dir
  test "symlink は lstat で弾かれ read_error になる", %{tmp_dir: tmp} do
    target = Path.join(tmp, "target.md")
    File.write!(target, "symlink 越しの規約")
    :ok = File.ln_s(target, Path.join(tmp, "system-footer.md"))

    Application.put_env(:kaoiro_server, :footer_dir, tmp)
    log = capture_log(fn -> :ok = FooterAssets.rebuild() end)

    assert FooterAssets.snapshot().system == FooterAssets.built_in_system_footer()
    assert log =~ "not a regular file (symlink)"
  end

  @tag :tmp_dir
  test "rebuild ごとに 2 軸 + 文字数 + 短縮 SHA を info で出す", %{tmp_dir: tmp} do
    write_footer(tmp, "system-footer.md", "provenance 用の規約")

    level = Logger.level()
    Logger.configure(level: :info)
    on_exit(fn -> Logger.configure(level: level) end)

    log = capture_log(fn -> use_footer_dir(tmp) end)

    assert log =~
             "footer rebuild layer=system input_state=file effective_source=file chars=15"

    assert log =~ "footer rebuild layer=user input_state=missing effective_source=absent"
    assert log =~ ~r/layer=system .* sha256=[0-9a-f]{16}/
    assert log =~ "layer=user input_state=missing effective_source=absent chars=0 sha256=-"
  end

  @tag :tmp_dir
  test "persona rebuild と競合しても footer 値が退行しない", %{tmp_dir: tmp} do
    footer_dir = Path.join(tmp, "footers")
    persona_dir = Path.join(tmp, "packs")
    File.mkdir_p!(footer_dir)
    File.mkdir_p!(persona_dir)
    write_footer(footer_dir, "system-footer.md", "競合下の system")
    write_footer(footer_dir, "user-footer.md", "競合下の user")

    original_persona_dir = Application.get_env(:kaoiro_server, :persona_dir)

    on_exit(fn ->
      if original_persona_dir == nil do
        Application.delete_env(:kaoiro_server, :persona_dir)
      else
        Application.put_env(:kaoiro_server, :persona_dir, original_persona_dir)
      end

      PersonaAssets.rebuild()
    end)

    Application.put_env(:kaoiro_server, :persona_dir, persona_dir)
    use_footer_dir(footer_dir)

    # PersonaWatcher 側 (pack rebuild) と FooterWatcher 側 (footer
    # rebuild) の event が同時に来た状況。どちらの owner も相手の
    # persistent_term key を書かないので、どの順に確定しても footer は
    # 内蔵版へ巻き戻らない。
    [
      Task.async(fn -> Enum.each(1..30, fn _ -> PersonaAssets.rebuild() end) end),
      Task.async(fn -> Enum.each(1..30, fn _ -> FooterAssets.rebuild() end) end)
    ]
    |> Task.await_many(30_000)

    assert FooterAssets.snapshot() == %{system: "競合下の system", user: "競合下の user"}
    assert PersonaAssets.prompt("default") == "競合下の system\n\n競合下の user"
  end
end
