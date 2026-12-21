---
status: implemented
last_updated: 2026-12-22
---

# 4. Start the trial

[← Previous: 3. Download the trial](03-download.md) ·
[Contents](README.md) ·
[Next: 5. Answer the questions →](05-questions.md)

Prepare (1, 2) → Download (3) → **Start (4, 5, 6)** →
Use (7, 8) → Stop and remove (9, 10)

On this page you start the trial and choose the folder that the agents can see.

## Where you are

![Map of the trial. You work in the terminal. Your answer there decides the shared folder.](../../../images/trial-manual/map/en-folder.svg)

You work in the **terminal**. Your answer there decides the shared folder, the
dashed box.

## 1. Think about the folder you will share

The trial shares one of your folders with the agents. They can read, change and
delete the files in it.

We suggest a new, empty folder. If you type nothing at the next question, the
trial makes an empty folder named `kaoiro-workspace` in your home folder. If you
want to choose a folder yourself, first read
[Points to note](cautions.md#the-shared-folder).

## 2. Start it

On Windows, open the folder with your user name in File Explorer, then the
folder `kaoiro-trial`, and double-click `kaoiro-trial-windows`. A new window
opens. From here on, "the terminal" means this window.

On a Mac or Linux, run this command in the same terminal as on page 3.

```sh
sh ./kaoiro-trial
```

The text is in English or Japanese, depending on your computer's language. To
choose English yourself, put `KAOIRO_LANG=en` and a space in front of the
command.

The setup of the trial begins, and questions appear in the terminal one after
another.

### The numbers on the screen

The setup is divided into steps. The first line of each step shows a number such
as `(1/11)`. The other questions in the same step do not show it. These numbers
count the steps of the setup. They are not the page or step numbers of this
manual.

| Number on the screen | What you do | Page |
| --- | --- | --- |
| `(1/11)` | Choose the shared folder | 4 (this page) |
| `(2/11)` and `(3/11)` | Accept two explanations | [5](05-questions.md) |
| `(4/11)` | Choose the engines | [5](05-questions.md) |
| The fifth | Download the engines | [5](05-questions.md) |
| From the sixth | Sign in to the engines you chose, one by one | [6](06-sign-in.md) |
| The last | Start kaoiro | [6](06-sign-in.md) |

The number after `/` is the total. At first it is the one for using all five
engines. After you choose, it goes down by the engines you left out: to 7 for one
engine, or 8 for two. It never goes up.

## 3. Choose the shared folder

When you see the question that starts with `(1/11) Shared folder` (1 in the
picture), press Enter without typing anything. The folder in `[ ]`, `kaoiro-workspace`, becomes the
shared folder.

![The terminal. Below the start command is the question about the shared folder. "(1/11) Shared folder" is marked 1.](../../../images/trial-manual/en/folder.png)

Instead of `/home/you`, you see the place of your own home folder. On Windows,
it is inside Ubuntu. To look into it, type `\\wsl$` in the address bar of File
Explorer and open Ubuntu, then home, then the name you chose for Ubuntu.

To use another folder, make it first and type `~/name-of-the-folder`. `~` means
your home folder. If the folder is not empty, you are asked
`Use this folder? [y/N]`. To use it, type `y` and press Enter.

## 4. Wait for the download

Docker downloads what the trial needs. A lot of text goes by. Just wait. This
step has no number.

![The terminal while Docker sets things up and downloads. The last line shows the progress and the word Pulling.](../../../images/trial-manual/terminal/download.png)

## Check that it worked

You are done when you see the heading `kaoiro trial setup` and a short
explanation. More questions follow, so leave the terminal as it is and go on to
the next page.

## To stop on the way

Hold Ctrl and press C to stop at any time. The sign-ins you finished are kept.
The next start goes on from the questions about your consent. It remembers the
shared folder and does not ask for it again, so the numbers begin at `(1/10)`. If
you stopped early, it begins with the question about the shared folder.

## If something goes wrong

- If you see `Cannot reach Docker.`, start Docker and try again.
- If you see `No such file`,
  [go to the trial's folder](09-stop-and-start.md#go-to-the-trials-folder) and
  try again.
- If you see `Server start failed.`, read
  [If something goes wrong](troubleshooting.md).

---

[← Previous: 3. Download the trial](03-download.md) ·
[Contents](README.md) ·
[Next: 5. Answer the questions →](05-questions.md)
