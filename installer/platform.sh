# macOS, Linux, and remaining Homebrew cask adapters.

readonly YBW_BREW_CASK_PACKAGES=(
    "loop"
    "openinterminal"
    "codeisland"
)

readonly YBW_BREW_TAPS=(
    "wxtsky/tap"
)

readonly YBW_BREW_TAP_CASKS=(
    "steipete/tap/codexbar"
)

ybw::brew::install_cask() {
    local cask="$1"
    local cask_name

    cask_name="${cask##*/}"
    if brew list --cask "$cask_name" &> /dev/null; then
        ybw::log::success "$cask_name already installed"
        return 0
    fi

    ybw::log::info "Installing $cask..."
    if brew install --cask "$cask"; then
        ybw::log::success "$cask_name installed"
        return 0
    fi

    ybw::log::warn "Failed to install $cask"
    return 1
}

ybw::brew::install_tap() {
    local tap="$1"

    if brew tap | grep -qx "$tap"; then
        ybw::log::success "$tap already tapped"
        return 0
    fi

    ybw::log::info "Tapping $tap..."
    if brew tap "$tap"; then
        ybw::log::success "$tap tapped"
        return 0
    fi

    ybw::log::warn "Failed to tap $tap"
    return 1
}

ybw::platform::configure() {
    ybw::log::step "Phase 3: Platform-Specific Setup"

    if ybw::platform::is_macos; then
        ybw::macos::apply_defaults
    elif ybw::platform::is_linux; then
        if ! ybw::linux::configure_timezone; then
            ybw::result::warn "Continuing without changing the system timezone"
        fi
    else
        ybw::log::info "No platform-specific setup for $(ybw::platform::name)"
    fi
}

ybw::macos::apply_defaults() {
    ybw::log::info "Configuring macOS defaults..."

    ybw::result::require "Configuring screenshot format" \
        defaults write com.apple.screencapture type jpg || return 1
    ybw::result::require "Configuring Preview persistence" \
        defaults write com.apple.Preview ApplePersistenceIgnoreState YES || return 1

    if ! chflags nohidden "$HOME/Library" 2>/dev/null; then
        ybw::result::warn "Could not make $HOME/Library visible"
    fi

    if ! ybw::macos::configure_timezone; then
        ybw::result::warn "Continuing without changing the system timezone"
    fi

    ybw::result::require "Showing hidden Finder files" \
        defaults write com.apple.finder AppleShowAllFiles YES || return 1
    ybw::result::require "Showing the Finder path bar" \
        defaults write com.apple.finder ShowPathbar -bool true || return 1
    ybw::result::require "Showing the Finder status bar" \
        defaults write com.apple.finder ShowStatusBar -bool true || return 1
    ybw::result::require "Enabling Dock autohide" \
        defaults write com.apple.dock autohide -int 1 || return 1
    ybw::result::require "Configuring Dock minimize effect" \
        defaults write com.apple.dock mineffect -string scale || return 1
    ybw::result::require "Minimizing windows into application icons" \
        defaults write com.apple.dock minimize-to-application -int 1 || return 1
    ybw::result::require "Hiding recent applications in the Dock" \
        defaults write com.apple.dock show-recents -int 0 || return 1
    ybw::result::require "Configuring Dock icon size" \
        defaults write com.apple.dock tilesize -int 44 || return 1
    ybw::result::require "Configuring global key repeat" \
        defaults write -g ApplePressAndHoldEnabled -bool false || return 1
    ybw::result::require "Configuring VS Code key repeat" \
        defaults write com.microsoft.VSCodeInsiders ApplePressAndHoldEnabled -bool false || return 1
    ybw::result::require "Configuring font smoothing" \
        defaults write -g AppleFontSmoothing -int 1 || return 1
    ybw::result::require "Configuring key repeat rate" \
        defaults write -g KeyRepeat -int 2 || return 1
    ybw::result::require "Configuring initial key repeat delay" \
        defaults write -g InitialKeyRepeat -int 15 || return 1
    ybw::result::require "Disabling automatic update checks" \
        sudo defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticCheckEnabled -bool false || return 1
    ybw::result::require "Disabling automatic update downloads" \
        sudo defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticDownload -bool false || return 1
    ybw::result::require "Disabling automatic macOS updates" \
        sudo defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticallyInstallMacOSUpdates -bool false || return 1

    if ! ybw::macos::configure_wifi_latency; then
        ybw::result::warn "Continuing with AirDrop, Handoff, and AirPlay advertisements enabled"
    fi

    killall Finder 2>/dev/null || true
    ybw::log::success "macOS defaults configured"
}

ybw::macos::configure_wifi_latency() {
    local helper="$YBW_INSTALL_ROOT/home/bin/mac-wifi-latency"

    if [[ ! -x "$helper" ]]; then
        ybw::log::warn "Wi-Fi latency helper is missing at $helper"
        return 1
    fi

    if ! "$helper" apply > /dev/null; then
        ybw::log::warn "Failed to disable the AWDL advertisements"
        return 1
    fi

    ybw::log::success "AWDL advertisements disabled for stable Wi-Fi latency"
    return 0
}

readonly YBW_TIMEZONE="Asia/Taipei"

ybw::macos::configure_timezone() {
    local current

    current="$(readlink /etc/localtime 2>/dev/null || true)"
    if [[ "$current" == *"/$YBW_TIMEZONE" ]]; then
        ybw::log::success "Timezone already set to $YBW_TIMEZONE"
        return 0
    fi

    ybw::log::info "Setting timezone to $YBW_TIMEZONE (requires administrator privileges)..."
    if sudo systemsetup -settimezone "$YBW_TIMEZONE"; then
        ybw::log::success "Timezone set to $YBW_TIMEZONE"
        return 0
    fi

    ybw::log::warn "Failed to set timezone to $YBW_TIMEZONE"
    return 1
}

ybw::linux::configure_timezone() {
    local current
    local timezone_file="/usr/share/zoneinfo/$YBW_TIMEZONE"

    if [[ ! -f "$timezone_file" ]]; then
        ybw::log::warn "Timezone data is unavailable at $timezone_file"
        return 1
    fi

    current="$(readlink /etc/localtime 2>/dev/null || true)"
    if [[ "$current" == *"/$YBW_TIMEZONE" ]]; then
        ybw::log::success "Timezone already set to $YBW_TIMEZONE"
        return 0
    fi

    ybw::log::info "Setting timezone to $YBW_TIMEZONE (requires administrator privileges)..."
    if ybw::command::exists timedatectl && \
        ybw::command::as_root timedatectl set-timezone "$YBW_TIMEZONE"; then
        ybw::log::success "Timezone set to $YBW_TIMEZONE"
        return 0
    fi

    ybw::log::info "Falling back to linking /etc/localtime directly..."
    if ybw::command::as_root ln -sfn "$timezone_file" /etc/localtime; then
        ybw::log::success "Timezone set to $YBW_TIMEZONE"
        return 0
    fi

    ybw::log::warn "Failed to set timezone to $YBW_TIMEZONE"
    return 1
}

ybw::macos::find_fish() {
    local candidate

    for candidate in \
        "$HOME/.local/state/nix/profiles/home-manager/home-path/bin/fish" \
        "$HOME/.nix-profile/bin/fish"
    do
        if [[ -x "$candidate" ]]; then
            printf '%s' "$candidate"
            return 0
        fi
    done

    candidate="$(command -v fish 2>/dev/null || true)"
    if [[ -n "$candidate" && -x "$candidate" ]]; then
        printf '%s' "$candidate"
        return 0
    fi

    return 1
}

ybw::macos::configure_fish_login_shell() {
    local fish_path="$1"
    local current_shell

    if [[ ! -x "$fish_path" ]]; then
        ybw::log::warn "Fish is not available at $fish_path"
        return 1
    fi

    if ! grep -Fxq "$fish_path" /etc/shells; then
        ybw::log::info "Registering $fish_path in /etc/shells..."
        if ! printf '%s\n' "$fish_path" | sudo tee -a /etc/shells > /dev/null; then
            ybw::log::warn "Failed to register $fish_path in /etc/shells"
            return 1
        fi
    fi

    local USER="${USER:-$(id -un)}"
    current_shell="$(/usr/bin/dscl . -read "/Users/$USER" UserShell 2>/dev/null | awk '{print $2}')"
    if [[ "$current_shell" == "$fish_path" ]]; then
        ybw::log::success "$fish_path is already the default shell"
        return 0
    fi

    ybw::log::info "Setting $fish_path as the default shell..."
    if sudo chsh -s "$fish_path" "$USER"; then
        ybw::log::success "Default shell changed to $fish_path"
        return 0
    fi

    ybw::log::warn "Failed to set $fish_path as the default shell"
    return 1
}

ybw::macos::install_optional_packages() {
    local cask
    local cask_name
    local failed=0
    local tap

    ybw::log::info "Installing optional Homebrew packages..."

    if ! ybw::command::exists brew; then
        ybw::log::error "Homebrew is required for --mac-apps"
        return 1
    fi

    for tap in "${YBW_BREW_TAPS[@]}"; do
        ybw::brew::install_tap "$tap" || failed=1
    done

    for cask in "${YBW_BREW_CASK_PACKAGES[@]}" "${YBW_BREW_TAP_CASKS[@]}"; do
        ybw::brew::install_cask "$cask" || failed=1
    done

    if [[ $failed -ne 0 ]]; then
        ybw::log::error "Optional Homebrew packages installation failed"
        return 1
    fi

    ybw::log::success "Optional Homebrew packages installation completed"
}

ybw::linux::install_fish() {
    local fish_path

    if fish_path="$(ybw::linux::find_fish)"; then
        ybw::log::success "System Fish is already installed at $fish_path"
        return 0
    fi

    ybw::log::info "Installing Fish for Linux..."

    if ybw::command::exists apt-get; then
        ybw::command::as_root apt-get update && ybw::command::as_root apt-get install -y fish
    elif ybw::command::exists dnf; then
        ybw::command::as_root dnf install -y fish
    elif ybw::command::exists yum; then
        ybw::command::as_root yum install -y fish
    elif ybw::command::exists pacman; then
        ybw::command::as_root pacman -S --needed --noconfirm fish
    elif ybw::command::exists zypper; then
        ybw::command::as_root zypper --non-interactive install fish
    elif ybw::command::exists apk; then
        ybw::command::as_root apk add fish
    else
        ybw::log::error "No supported Linux package manager found (apt, dnf, yum, pacman, zypper, or apk)"
        return 1
    fi

    fish_path="$(ybw::linux::find_fish)" || {
        ybw::log::error "Fish installation completed without a stable system executable"
        return 1
    }

    ybw::log::success "Fish installed at $fish_path"
}

ybw::linux::configure_fish_login_shell() {
    local fish_path="$1"
    local current_shell

    if [[ ! -x "$fish_path" ]]; then
        ybw::log::warn "Fish is not executable at $fish_path"
        return 1
    fi

    if ! ybw::linux::is_stable_shell "$fish_path"; then
        ybw::log::error "Refusing generation-bound Fish login shell: $fish_path"
        return 1
    fi

    if [[ -f /etc/shells ]] && ! grep -Fxq "$fish_path" /etc/shells; then
        ybw::log::info "Registering $fish_path in /etc/shells..."
        if ! printf '%s\n' "$fish_path" | ybw::command::as_root tee -a /etc/shells > /dev/null; then
            ybw::log::warn "Failed to register $fish_path in /etc/shells"
            return 1
        fi
    fi

    local USER="${USER:-$(id -un)}"
    current_shell="$(getent passwd "$USER" 2>/dev/null | cut -d: -f7)"
    current_shell="${current_shell:-${SHELL:-}}"
    if [[ "$current_shell" == "$fish_path" ]]; then
        ybw::log::success "$fish_path is already the default shell"
        return 0
    fi

    ybw::log::info "Setting $fish_path as the default shell..."
    if ybw::command::as_root chsh -s "$fish_path" "$USER"; then
        ybw::log::success "Default shell changed to $fish_path"
        return 0
    fi

    ybw::log::warn "Failed to set $fish_path as the default shell"
    return 1
}
