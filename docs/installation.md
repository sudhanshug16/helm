# Installing Helm

Helm ships as an app for your computer (which bundles the `helm` / `helmd` binary and shows Helm in the [Ardia](https://ardia.dev) browser) and as a standalone single-file CLI & daemon binary with zero GUI dependencies. Pick whichever matches your machine.

## Platform support matrix

| Platform | Desktop app | Standalone CLI & daemon (`helm` / `helmd`) | Installer command |
| --- | --- | --- | --- |
| **macOS Apple Silicon (`darwin-arm64`, macOS 15+)** | Yes (signed & notarized `.dmg`, native Blood + AppKit) | Yes (`helmd-<ver>-darwin-arm64.tar.gz`) | `curl -fsSL .../install.sh \| bash` |
| **Linux `x86_64` (`linux-x64`)** | Yes (`.AppImage` & `.deb`, native Blood + GTK4) | Yes (`helmd-<ver>-linux-x64.tar.gz`) | `curl -fsSL .../install.sh \| bash` (or `--cli-only` / `--deb`) |
| **Linux `arm64` (`linux-arm64`)** | Yes (`.AppImage` & `.deb`, native Blood + GTK4) | Yes (`helmd-<ver>-linux-arm64.tar.gz`) | `curl -fsSL .../install.sh \| bash` (or `--cli-only` / `--deb`) |
| **Windows `x64` (`windows-x64`, Windows 10 2004+ / Windows 11)** | Yes (`Helm_<ver>_x64.exe` per-user installer & `.zip`, native Blood + Win32) | Yes (`helmd-<ver>-windows-x64.zip`) | Double-click `Helm_<ver>_x64.exe` from [GitHub Releases](https://github.com/sudhanshug16/helm/releases/latest) |
| **Android** | Sideload `.apk` | — | [GitHub Releases](https://github.com/sudhanshug16/helm/releases/latest) |

> **macOS Intel (`darwin-x64`) or other architectures:** Build from source with Bun (see [Building from source](#building-from-source)).

---

## Desktop + local daemon

Best for laptops and workstations. The Helm app starts and updates the local daemon, and Helm's pages (chats, Work, Apps, Clips, Memory, Settings) are tabs in the Ardia browser. Dictation, Ask Helm and the clip recorder are part of the app.

The app has no main window. The first time it opens, a small setup window gets you from nothing to a new chat:

1. **Install Ardia**, from [ardia.dev](https://ardia.dev).
2. **Add Helm to Ardia.** The app does this by itself.
3. **Turn Helm on** in Ardia, under **Settings › Plugins**.
4. On a Mac, allow what ⌘J and dictation need. You can skip this.

After that the app is a menu bar item (**Set Up…** opens the window again). More in [docs/ardia](ardia/helm-app.md).

### macOS (Apple Silicon) & Linux (`x86_64` & `arm64`)

```sh
# macOS (installs /Applications/Helm.app + ~/.local/bin/helm & helmd)
# Linux x86_64 / arm64 (installs ~/.local/bin/Helm.AppImage + ~/.local/bin/helm & helmd)
curl -fsSL https://raw.githubusercontent.com/sudhanshug16/helm/master/scripts/install.sh | bash
```

Options:
- **Debian / Ubuntu `.deb`:** `... | bash -s -- --deb` (pulls in required Linux libraries automatically via `apt`)
- **Desktop app only:** `... | bash -s -- --desktop-only`
- **User-local macOS app dir:** `... | bash -s -- --app-dir "$HOME/Applications"`

Helm's desktop app (built from [apps/mac](../apps/mac/README.md)) is one native app written in Blood for macOS, Linux, and Windows:
- **macOS:** `Helm_<version>_aarch64.dmg` (AppKit; requires Apple Silicon and macOS 15 or newer).
- **Linux:** `Helm_<version>_amd64.AppImage` / `.deb` and `Helm_<version>_aarch64.AppImage` / `_arm64.deb` (GTK4 + `gtk4-layer-shell`, D-Bus, PipeWire).
- **Windows:** `Helm_<version>_x64.exe` (single-file per-user installer) and `Helm_<version>_x64.zip` (portable / self-update archive; requires Windows 10 version 2004 / build 19041 or Windows 11, zero extra runtime dependencies).

### Windows (`x64`)

1. Download `Helm_<version>_x64.exe` from the [latest release](https://github.com/sudhanshug16/helm/releases/latest).
2. Double-click it. It installs into `%LOCALAPPDATA%\Programs\Helm` for your account only (**no administrator rights needed**), adds a Start Menu shortcut, registers `helm://` links, adds `helm` to your user `PATH`, and launches Helm in the system tray.
   - **If Windows Defender SmartScreen warns "Windows protected your PC" (unsigned builds):** until Azure Trusted Signing is enabled on releases, click **More info** and then **Run anyway**. You can verify the download first against `SHA256SUMS.txt` with `certutil -hashfile Helm_<version>_x64.exe SHA256`.
3. To upgrade, either click **Update to Latest** in Helm's tray menu or run a newer `Helm_<version>_x64.exe` directly — it stops the running copy, upgrades in place, and relaunches while keeping your data in `%USERPROFILE%\.helm`.
4. To uninstall, open **Settings → Apps → Installed apps** in Windows and choose **Helm → Uninstall** (or run `%LOCALAPPDATA%\Programs\Helm\Uninstall Helm.exe`).

Nothing extra needs to be installed on Windows: screen recording uses Windows.Graphics.Capture and Media Foundation (H.264/AAC), audio uses WASAPI (microphone + computer sound loopback), and Ask Helm uses Windows UI Automation.

#### Linux runtime requirements

`gtk4-layer-shell` is bundled with both the `.deb` and AppImage (no distro package required, so Ubuntu 24.04 LTS works out of the box). The `.deb` package installs the remaining system dependencies automatically. When running the AppImage, Helm checks for required libraries on startup and prints the exact install command if anything is missing:

- **Debian / Ubuntu (24.04+ / Debian 13+):**
  `sudo apt install libgtk-4-1 libwayland-client0 libdbus-1-3 libcurl4 libx11-6 pipewire-bin ffmpeg wtype wl-clipboard grim`
- **Fedora:**
  `sudo dnf install gtk4 libwayland-client dbus-libs libcurl libX11 pipewire-utils ffmpeg wtype wl-clipboard grim`
- **Arch Linux:**
  `sudo pacman -S gtk4 wayland dbus curl libx11 pipewire ffmpeg wtype wl-clipboard grim`

(`wtype`, `wl-clipboard`, `grim`, `pipewire`, and `ffmpeg` power dictation, screen/audio recording, and Ask Helm on Wayland/Hyprland; without `wtype`, dictation copies text to your clipboard and says so on screen.)

### If you have Helm's Chrome extension

Helm has none any more: agents use Ardia's tabs and helmd's own Chromium. An installed one no longer connects and its popup says so. Remove it in `chrome://extensions`, then delete `~/.local/share/helm/chrome-extension` if the installer put it there.

### How the Helm app exposes `helm` in your shell

The Helm app bundles the compiled daemon/CLI binary inside the app bundle (on macOS: `/Applications/Helm.app/Contents/Resources/bin/helmd`).

- **Automatic on launch:** Whenever the installed app opens, it links `~/.local/bin/helm` (and `/usr/local/bin/helm` if `/usr/local/bin` is already user-writable) to the bundled binary.
- **One-click `/usr/local/bin` install on macOS:** If `/usr/local/bin` requires administrator privileges and `~/.local/bin` isn't in your shell `$PATH`, open **Settings → General** and click **Set up the helm command** under **Helm app**.
- **Stays in sync with updates:** Because the symlink points into `/Applications/Helm.app/Contents/Resources/bin/helmd`, app updates upgrade the shell `helm` command automatically with no extra steps.

---

## CLI / daemon-only & headless Linux

Best for SSH devboxes, cloud VMs, Docker hosts, Raspberry Pi / AWS Graviton (`arm64`), or machines where you only want `helm hub` and/or a headless `helm d` pod. Requires **no GUI libraries or display server** — only `curl`, `bash`, `tar`, and `sha256sum`.

```sh
# Installs ~/.local/bin/helmd and ~/.local/bin/helm (works on Linux x86_64, Linux arm64, and macOS arm64)
curl -fsSL https://raw.githubusercontent.com/sudhanshug16/helm/master/scripts/install.sh | bash -s -- --cli-only
```

(`--daemon-only` is an exact alias for `--cli-only`.)

### Windows (`x64`) — standalone CLI & daemon only

For servers or terminals where you only want the CLI & daemon without the tray app, unpack `helmd-<version>-windows-x64.zip` from the [latest release](https://github.com/sudhanshug16/helm/releases/latest) and run `helmd.exe`: alone it starts the daemon, with a command (`helmd hub login`, `helmd join ...`, `helmd update`) it is the CLI. For the full desktop experience, use `Helm_<version>_x64.exe` above.

### Common headless options

```sh
# Install system-wide so every shell and systemd unit finds `helm` without editing ~/.bashrc
curl -fsSL https://raw.githubusercontent.com/sudhanshug16/helm/master/scripts/install.sh | sudo bash -s -- --cli-only --bin-dir /usr/local/bin

# Pin a specific version
curl -fsSL https://raw.githubusercontent.com/sudhanshug16/helm/master/scripts/install.sh | bash -s -- --cli-only --version v0.1.125
```

If you installed to the default `~/.local/bin` and your shell doesn't include it yet:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc   # or ~/.zshrc
export PATH="$HOME/.local/bin:$PATH"
helm --version
```

### Standalone CLI vs running the daemon

You do **not** need to run `helm d` just to use Helm Hub with local coding CLIs:

- **Hub CLI only (no daemon needed):** `helm hub login`, `helm hub status`, `helm hub providers`, `helm hub auth`, `helm hub setup`, `helm hub unsetup` store credentials in `~/.helm/hub-cli.json` and talk directly to your Hub server.
- **Headless pod daemon (`helm d`):** Run `helm d` when you want this machine to act as a Helm pod (agents, task graph, schedules, events, Tailscale mesh). Pair it to your main pod with `helm join <code|url>`. The standalone binary has no pages of its own: you see its work in Helm on a paired computer, or on the phone.

### Headless OAuth login

When connecting a subscription provider (`claude`, `codex`, `antigravity`) from a remote SSH machine with no local browser:

```sh
helm hub auth <slug> --no-browser
```

Open the printed URL in your laptop's browser, sign in, and paste the final redirect URL (or `code#state`) back into the terminal — or connect accounts directly from `https://<your-hub>/dashboard#providers`.

### Running `helm d` under systemd (Linux)

Example user service (`~/.config/systemd/user/helmd.service`). Keep this name: Helm's updates restart `helmd.service`, and under another name the old version would run on. If you have one called `helm.service`, run `systemctl --user disable --now helm` and rename the file.

```ini
[Unit]
Description=Helm Pod Daemon
After=network-online.target

[Service]
ExecStart=%h/.local/bin/helm d
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

Enable and start:

```sh
systemctl --user daemon-reload
systemctl --user enable --now helmd
journalctl --user -u helmd -f
```

---

## Kubernetes `helm` collision safety

If you already have Kubernetes `helm` installed at `/usr/local/bin/helm` or `~/.local/bin/helm`:

- **`install.sh`**, **the Helm app's PATH linker**, and **standalone `helmd` self-updates** all inspect existing files/symlinks before writing and **never overwrite a foreign `helm` binary**.
- `helmd` is always installed alongside it and accepts every `helm` subcommand (`helmd hub ...`, `helmd join ...`, `helmd --version`, or plain `helmd` to start the daemon).
- Alternatively, install to a separate directory (`--bin-dir "$HOME/.helm/bin"`) or create an alias such as `alias helm-ai="$HOME/.local/bin/helmd"`.

---

## Private forks & mirrors

The official repository `sudhanshug16/helm` is public and requires no GitHub token. If you install from a private fork (`--repo owner/helm`), either:

- Sign in with `gh auth login`, or
- Export `GH_TOKEN` / `GITHUB_TOKEN` with `Contents: read` access before running `install.sh`.

---

## Updates & telemetry

- **CLI self-update (`helm update`):** Run `helm update` (or `helmd update`) to check GitHub Releases, verify `SHA256SUMS.txt`, and atomically update your CLI binary in place.
  - `helm update --check` — check if a newer release is available without modifying anything
  - `helm update --version v0.1.126` — pin or roll back to a specific tag (`--force` reinstalls the current version)
  - On macOS when `helm` is symlinked into `/Applications/Helm.app`, `helm update` updates the full signed `Helm.app` bundle rather than modifying files inside it, keeping macOS code signing intact.
  - Standalone updates preserve the sibling `helm -> helmd` symlink without touching a foreign Kubernetes `helm` binary, and remind you if a running local `helmd` needs a restart.
- **Updates from Helm:** When a newer version is there, the menu bar item offers it. Open **Settings → Updates** in Helm to see every pod and client version across your mesh, update one device or all of them, or enable synced **Auto-update**. All downloads are verified against `SHA256SUMS.txt` before replacing files. A Mac app is also only replaced by one with the same signature, in the version that was asked for.
- **Linux `.deb`:** Update via `apt` or re-run `install.sh --deb`.
- **Crash & error reporting:** Release builds report scrubbed errors to Sentry when `SENTRY_DSN` is configured at build time (tokens, prompts, transcripts, request bodies, IPs, and usernames are stripped; Session Replay is never enabled). Turn it off in **Settings → General → Privacy** or set `HELM_TELEMETRY=0` / `DO_NOT_TRACK=1`.

---

## Building from source

For unsupported architectures or local development:

```sh
git clone https://github.com/sudhanshug16/helm.git
cd helm
mise install          # or install Bun matching mise.toml
bun install
bun run --cwd packages/daemon build:binary --outfile "$HOME/.local/bin/helmd"
ln -sf helmd "$HOME/.local/bin/helm"
```

---

## Uninstall

- **CLI / daemon-only:** Remove `~/.local/bin/helm`, `~/.local/bin/helmd` (and `/usr/local/bin/helm` if linked there). Local pod data and credentials live in `~/.helm/` — delete that directory only if you want to remove local tasks, history, and Hub CLI login state.
- **macOS app:** Quit Helm from its menu bar item, move `/Applications/Helm.app` to Trash, and remove any symlink at `/usr/local/bin/helm` or `~/.local/bin/helm`.
- **Linux app:** Remove `~/.local/bin/Helm.AppImage` (or `sudo apt remove helm` for `.deb`).
- **Windows app:** Open **Settings → Apps → Installed apps** and uninstall **Helm** (or run `%LOCALAPPDATA%\Programs\Helm\Uninstall Helm.exe`). Your chats and settings in `%USERPROFILE%\.helm` stay unless you delete that folder.
- **Helm in Ardia:** Remove the folder `plugins/helm` and the file `helm.json` from Ardia's config folder (`~/.config/ardia`).
- **Revert coding CLI configs first:** Run `helm hub unsetup all` before uninstalling to cleanly restore `~/.claude/settings.json`, `~/.codex/config.toml`, `~/.gemini/antigravity-cli/settings.json`, and shell profile blocks.
