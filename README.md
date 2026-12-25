# JioCloudPlay

A Linux client for [JioGames Cloud](https://cloudplay.jiogames.com).

The website works, but I wanted to skip the browser tab and the same start screens every time. So this is two things:

- a **launcher** (GTK4) where you type a game's name, hit Enter, and you're off
- a **game window** (Electron) that runs the stream and adds a few things the site doesn't have

You can also [put your games in your app menu](#games-in-your-app-menu) and open them like any installed game.

It's unofficial and has nothing to do with Jio. You need your own JioGames Cloud account, and the games still run on their servers.

## What you get

- The whole catalog as a cover grid, with search, favourites, recents and filters by genre and vendor
- Start screens skipped for you ("Enter Fullscreen", "Press any key", the green Play button)
- A stats overlay: ping, jitter, packet loss, bitrate, FPS, resolution, decode time
- Recording and screenshots
- Playtime tracking, stored only on your machine
- **Your games in your app menu**, with their cover as the icon. Click one and it goes straight into the game
- A low latency switch, if your connection is good enough for it

## Screenshots

<table>
<tr>
<td width="50%" align="center" valign="top"><b>Library</b><br><img src="docs/screenshots/library.jpg" alt="The launcher showing the game library as a cover grid"></td>
<td width="50%" align="center" valign="top"><b>Favourites</b><br><img src="docs/screenshots/favourites.jpg" alt="The Favourites tab with a dozen starred games"></td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><b>In game, with stats</b><br><img src="docs/screenshots/hud.jpg" alt="Just Cause 4 running with the stats overlay in the top right corner"></td>
<td width="50%" align="center" valign="top"><b>Type to search</b><br><img src="docs/screenshots/search.jpg" alt="Search results for lego"></td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><b>Settings</b><br><img src="docs/screenshots/settings.jpg" alt="Settings dialog"></td>
<td width="50%"></td>
</tr>
</table>

## Before you install

I built this for my own laptop: CachyOS, Hyprland, an old Intel iGPU. That's where it gets used, so keep that in mind.

- **Wayland and X11.** It's used daily on Wayland. Also supports X11, although it isnt tested much.
- **GPU recording** uses `wf-recorder` on Hyprland and `ffmpeg` on X11. Elsewhere (GNOME, KDE, NVIDIA) it tries `gpu-screen-recorder` if you have it, which is new and **not tested yet**. If none of these work you get the built-in recorder, which costs a lot more CPU.
- Other distros and compositors may well work. I haven't tried them.

### System packages

Pick your distro. The `wf-recorder`, `ffmpeg` and `libnotify` ones are optional (GPU recording, fixing up software recordings, notifications).

<details>
<summary><b>Arch, CachyOS and friends</b></summary>

```sh
sudo pacman -S --needed nodejs npm git gtk4 libadwaita python-gobject xdg-utils \
  wf-recorder ffmpeg libnotify
# only for GNOME, KDE or NVIDIA recording
sudo pacman -S --needed gpu-screen-recorder
```

</details>

<details>
<summary><b>Fedora</b></summary>

```sh
sudo dnf install nodejs nodejs-npm git gtk4 libadwaita python3-gobject xdg-utils \
  wf-recorder ffmpeg-free libnotify
```

</details>

<details>
<summary><b>openSUSE Tumbleweed</b></summary>

```sh
sudo zypper install nodejs-default npm-default git python3-gobject typelib-1_0-Gtk-4_0 typelib-1_0-Adw-1 xdg-utils \
  wf-recorder ffmpeg libnotify-tools
```

</details>

<details>
<summary><b>Ubuntu 26.04</b></summary>

```sh
sudo apt install nodejs npm git python3-gi gir1.2-gtk-4.0 gir1.2-adw-1 xdg-utils webp-pixbuf-loader \
  wf-recorder ffmpeg libnotify-bin
```

</details>

<details>
<summary><b>Debian 13 and Ubuntu 24.04</b></summary>

Their own Node is too old, so first install Node 22.12 or newer (with npm) from [nodejs.org](https://nodejs.org/en/download). Then:

```sh
sudo apt install git python3-gi gir1.2-gtk-4.0 gir1.2-adw-1 xdg-utils webp-pixbuf-loader \
  wf-recorder ffmpeg libnotify-bin
```

</details>

Whatever you're on, you need Node 22.12 or newer. Only CachyOS has actually been used to run the app.

## Install

```sh
git clone https://github.com/thedhamibro/jiocloudplay.git
cd jiocloudplay
./scripts/install.sh
```

That installs the dependencies, builds the app and adds **JioCloudPlay** to your app menu. Run it again after a `git pull`, or if you move the folder.

## Run

Open **JioCloudPlay** from your app menu.

The first time, click the person icon in the top bar, log in, close that window and press `Ctrl+R`. The game list loads and you're set. The login is remembered.

## Games in your app menu

This is the quickest way to play. Add a game once, and from then on you search its name in your app menu (or Rofi, Fuzzel, whatever you use), hit Enter, and it opens straight into the game.

- **One game:** select it in the launcher and press `Ctrl+M`. A pin badge shows it's added. Press `Ctrl+M` again to remove it.
- **All your favourites:** open settings (`Ctrl+,`), go to **App menu** and click **Add favourites**. **Remove all** is right next to it.

Each entry uses the game's name and its cover as the icon. When the game list refreshes, entries are updated, and games that have left the catalogue are removed.

If a game is already running, clicking another one won't work

### From a terminal

`./scripts/start.sh` opens the launcher too. If you already know a game's id (the `game_id` in its page URL on the website), you can skip the launcher:

```sh
./scripts/start.sh 2336
```

Starting a second game this way while one is running is refused, so you don't lose your session by accident. `--force` overrides that:

```sh
./scripts/start.sh --force 2336
```

App menu entries can be managed from here too:

```sh
./launcher/jcloudplay-launcher --add-entry 2336
./launcher/jcloudplay-launcher --remove-entry 2336
./launcher/jcloudplay-launcher --list-entries
```

`./scripts/stop.sh` closes the game window and the launcher. Other Electron apps are left alone.

## Keys

**In the launcher**

| Key | Does |
| --- | --- |
| just type | search |
| `Enter` | play the top result, or the selected game |
| `Down` | jump into the grid |
| `Ctrl+D` | favourite |
| `Ctrl+M` | add to or remove from the app menu |
| `Ctrl+R` | refresh the game list |
| `Ctrl+1` `2` `3` | All, Favourites, Recent |
| `Ctrl+L` | logs |
| `Ctrl+,` | settings |
| `Ctrl+Q` | quit |

**In a game**

| Key | Does |
| --- | --- |
| `Ctrl+Shift+O` | stats overlay |
| `Ctrl+Shift+R` | start or stop recording |
| `Ctrl+Shift+P` | screenshot |
| `F11` | fullscreen |

Recordings go to `~/Videos/JCloudPlay` and screenshots to `~/Pictures/JCloudPlay`. Both can be changed in settings.

GPU recording captures what's on screen plus your system audio. Keep the game visible, and remember that a notification popping up or a call in the background ends up in the video too.

## Where things live

| Path | What |
| --- | --- |
| `~/.config/jcloudplay/` | your login, settings, favourites, playtime |
| `~/.cache/jcloudplay/` | game list, cover art, logs (last 30) |

## Things you should know

- To read stream stats, the game window injects a script into the page and removes the site's Content Security Policy headers. It also runs without Electron's sandbox. That makes it less locked down than your browser, so use it for JioGames and nothing else.
- Auto-skip and fast launch depend on how Jio's site works today. If they change it, these can break. Both can be turned off in settings.
- Using a third-party client might not be something Jio's terms allow. I don't know. 

## Code map

```
launcher/    GTK launcher and app menu entries
electron/    game window: launching, catalog export, recording, playtime, settings
  preload/   runs inside the page: stats, overlay, hotkeys, auto-skip
scripts/     install, start and stop
tools/       Chrome DevTools helpers I use for debugging
```

After changing anything in `electron/`, run `npm run build` again.

## Credits and license

Started from [JCloudPlay](https://github.com/1nv1sibl3/JCloudPlay) by Om Honrao (1nv1sibl3), then cut down and reworked for Linux. MIT, see [LICENSE](LICENSE).
