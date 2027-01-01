---
status: implemented
last_updated: 2027-01-02
---

# Points to note

[← Back to the contents](README.md)

Run the trial on a computer that you use yourself and trust.

## What the agents can reach

![Map of what the agents can reach. "Within reach" marks the inside of the trial, the shared folder, other services on this computer, and the internet with the devices on your network.](../../../images/trial-manual/map/en-reach.svg)

The parts marked "Within reach" are the ones that agents can read or connect to.
Note that there is more than the shared folder.

## The shared folder

- Agents can read, change and delete the files in it. Leave important files
  out, or keep a copy somewhere else.
- Do not choose a folder that holds passwords or keys. Avoid `/tmp`, `/run` and
  `/var/run` too. The trial refuses some places, such as your home folder, but it
  does not check what a folder contains.
- On Windows, we suggest a folder inside Ubuntu. In a folder on drive C, the
  agents' tools may not notice changes that you make from Windows.
- If you keep keys and settings together in one folder and link to them from
  places such as `~/.ssh`, do not choose that folder either. The trial does not
  check where such links lead ([more detail](../../standalone-trial.md#risks)).
- A folder from someone else can contain settings for agents, and these can run
  commands as soon as an agent opens the folder. Do not use a folder if you do
  not know what is in it.

## Agents and each other

- The agents in the trial use the same place together. Every agent can also
  read and change the sign-ins, settings and conversations inside the trial.
- If you notice a strange change, [remove the trial](10-remove.md) and set it up
  again with an empty folder. That gives you a clean start.

## The network

- Agents can connect to the internet, to devices on the same network and to
  other services that run on this computer.
- An agent may send information it can read to an outside service when it
  judges that its work needs this. kaoiro does not prompt it to do so. Keep
  information that must not leave your computer out of the shared folder.
- Only this computer can open kaoiro://agents.

## Requests for permission

- The engine decides whether to ask before it acts. Some actions go ahead
  without asking.
- Engines have their own way of limiting where commands can act, called a
  sandbox. It is not available in the trial. The commands of an agent can change
  or delete files in the shared folder and inside the trial. Use a new, empty
  folder and leave important files out of it.
- [Engines and sign-in](engines.md) explains how the engines differ.

## The answers of the AI

- With every engine, the answers can be wrong, incomplete or out of date, even
  when they sound certain. Do not rely on facts in them without checking them
  yourself.

## Costs

- What the agents use counts against your own account and plan. The more agents
  you run, the faster it is used up. [Engines and sign-in](engines.md) says where
  something can cost more than your plan.
- If the shared folder contains Claude settings, a key or address in them can be
  used instead of your sign-in. A new, empty folder has no such settings.

## The download

- The check after the download ([step 3](03-download.md)) only finds a damaged
  file. The `.sha256` file that it uses comes from the same address as the
  trial. It does not prove who published the file, and the download has no
  signature.

## More detail

Read [Risks in the guide](../../standalone-trial.md#risks) and
[SECURITY.md](../../../../SECURITY.md#trying-kaoiro-on-your-own-machine).

---

[← Back to the contents](README.md)
