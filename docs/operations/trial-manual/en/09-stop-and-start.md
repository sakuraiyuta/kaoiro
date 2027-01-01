---
status: implemented
last_updated: 2027-01-02
---

# 9. Stop and start again

[← Previous: 8. Talk to an agent](08-first-conversation.md) ·
[Contents](README.md) ·
[Next: 10. Remove the trial →](10-remove.md)

Prepare (1, 2) → Download (3) → Start (4, 5, 6) →
Use (7, 8) → **Stop and remove (9, 10)**

This page is for everyday use. Read only the parts you need.

## Where you are

![Map of the trial. You work in the terminal. The commands stop and start the trial in the Docker box.](../../../images/trial-manual/map/en-terminal.svg)

You work in the **terminal**. The commands you run there stop and start the
trial, the dashed box.

## Go to the trial's folder

Run every command in the folder that holds `kaoiro-trial` and `compose.yaml`.
When you open a new terminal, first go there with this command.

```sh
cd ~/kaoiro-trial
```

### On Windows

Open PowerShell and use the same command to go there. In the commands on this
page, write `.\kaoiro-trial-windows.cmd` instead of `sh ./kaoiro-trial`, for
example `.\kaoiro-trial-windows.cmd stop`. You can also start the trial with a
double-click, as on [page 4](04-start.md#2-start-it).
When you are done, stop the trial and then press Enter in the window you started
it from. If you closed the window first and the trial stopped, start it again and
[bring back your agents](#bring-back-your-agents).

## Stop it

```sh
sh ./kaoiro-trial stop
```

It is done when you can type the next command and no error is shown. Running
agents stop. Your sign-ins and conversations are kept.

![The terminal. Below the stop command, two lines about containers end in Stopped. Below them is the sign that you can type the next command.](../../../images/trial-manual/en/stop.png)

## Start it, or open the page again

```sh
sh ./kaoiro-trial
```

Your browser opens kaoiro://agents without asking any questions. If you close
the page, the same command opens it again.

The trial does not start by itself after you restart the computer. Start Docker,
then run this command.

### Bring back your agents

When you start the trial again after a stop, your agents are still there,
listed as not connected. For this part, use the **browser**.

1. Choose **Restore offline agents** at the top (1 in the picture).
2. Check that `One` and `Two` are both selected, then choose
   **Restore 2 selected agents**.

![Restore offline agents at the top is marked 1. One and Two are listed as not connected below the waiting room.](../../../images/trial-manual/en/restore.png)

For a single agent, choose **Restore** beside its name.
The agent continues the last saved session or starts a new one if none was saved.
Do not choose **Delete**. It removes the agent and what is needed to bring back
its conversation. You cannot undo this.

## Choose the folder or engines again

```sh
sh ./kaoiro-trial setup
```

You get the same questions as on pages [4](04-start.md) to [6](06-sign-in.md).
To keep the shared folder, press Enter without typing anything.
Running agents stop. Your sign-ins are kept. You can
[bring back your agents](#bring-back-your-agents) as described above.

## Change to a new version

1. Run the steps of [page 3](03-download.md) again. They put the newest
   version into the same folder. Do this when the command you ran before has
   finished and you can type the next one. If a trial command is running in
   another terminal, wait until it is done.
2. Run the start command in that folder.
3. When you are asked `Continue? [y/N]`, type `y` and press Enter. The engines are
   downloaded again, so this takes a while.
4. If you see the questions of the setup, answer them again. When you change from
   version `2026.12.30.2`, they appear if you use an API key of Codex, Grok or
   Muse Code or a Claude Console account, because the setup now shows who their
   terms are for. If you choose the same way and keep what is saved, your
   sign-ins and keys stay
   ([more](../../standalone-trial.md#change-to-a-new-version)).

The old version stops by itself. Your sign-ins and conversations are kept, and
you can [bring back your agents](#bring-back-your-agents). If you go back to an
older version, it may not be able to open them. The programs of the old version
stay and take up space until you [remove the trial](10-remove.md).

## If something goes wrong

- If you see `No such file`, [go to the trial's folder](#go-to-the-trials-folder)
  and try again.
- If you see `Cannot reach Docker.`, start Docker and try again.

---

[← Previous: 8. Talk to an agent](08-first-conversation.md) ·
[Contents](README.md) ·
[Next: 10. Remove the trial →](10-remove.md)
