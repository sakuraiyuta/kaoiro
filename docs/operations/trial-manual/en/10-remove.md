---
status: implemented
last_updated: 2026-12-30
---

# 10. Remove the trial

[← Previous: 9. Stop and start again](09-stop-and-start.md) ·
[Contents](README.md)

Prepare (1, 2) → Download (3) → Start (4, 5, 6) →
Use (7, 8) → **Stop and remove (9, 10)**

On this page you remove the trial when you no longer need it. If you want to
keep using it, you do not have to read this page.

## Where you are

![Map of the trial. You work in the terminal. The command removes the trial from the Docker box.](../../../images/trial-manual/map/en-terminal.svg)

You work in the **terminal**. The command you run there removes the trial, the
dashed box. The shared folder is not removed.

## What goes and what stays

| Removed | Kept |
| --- | --- |
| The programs of the trial | The shared folder and the files in it |
| The sign-ins, settings and conversations inside the trial | The folder where you unpacked the trial |
| | An empty folder named `.kaoiro-trial` in your home folder, which is normally hidden |

You cannot get back what is removed. Your accounts and plans at the providers do
not change.

## 1. Go to the trial's folder

```sh
cd ~/kaoiro-trial
```

## 2. Run the remove command

You do not have to stop the trial first. On Windows, run
`.\kaoiro-trial-windows.cmd remove`. On a Mac or Linux, run this command.

```sh
sh ./kaoiro-trial remove
```

It lists what it will delete.

## 3. Read the list and answer

When you see `Type "remove" to continue:` (1 in the picture), type `remove` and
press Enter. To
keep the trial, type something else or press only Enter. It then says
`Nothing was removed.` (up to version `2026.12.30.2`, it says nothing).

After you start the command, do not press a key until this question appears. An
extra Enter counts as your answer, and nothing is removed.

![The terminal. Below the remove command is the list of what will be deleted. The last line, which asks you to type "remove", is marked 1, and remove has been typed.](../../../images/trial-manual/en/remove.png)

## Check that it worked

It is done when you see `The removal of the trial is complete.` If you see
`Nothing was removed.`, run the same command again.

Up to version `2026.12.30.2`, neither text is shown. There it is done when you
have typed `remove`, you can type the next command and no error is shown. If you
could type the next command before you had typed `remove`, nothing is removed
yet. Run the same command again.

Delete the things that stay yourself if you do not need them. Before you delete
the shared folder, check whether the agents made files that you want to keep.
`.kaoiro-trial` does no harm if you leave it.

## If something goes wrong

- If you see `Some trial resources remain.`, run the same command again.
- If you see `Cannot reach Docker.`, start Docker and try again.

---

[← Previous: 9. Stop and start again](09-stop-and-start.md) ·
[Contents](README.md)
