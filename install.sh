#!/bin/bash

set -e

DOTFILES_DIR="$(cd "$(dirname "$0")" && pwd)"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
NC='\033[0m' # No Color

info() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

warn() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

# Create symlink with backup
create_link() {
    local src="$1"
    local dest="$2"

    # Create parent directory if it doesn't exist
    mkdir -p "$(dirname "$dest")"

    if [ -L "$dest" ]; then
        # Already a symlink
        if [ "$(readlink "$dest")" = "$src" ]; then
            info "Already linked: $dest"
            return 0
        else
            warn "Removing existing symlink: $dest"
            rm "$dest"
        fi
    elif [ -e "$dest" ]; then
        # File or directory exists, backup it
        local backup="${dest}.backup.$(date +%Y%m%d%H%M%S)"
        warn "Backing up existing file: $dest -> $backup"
        mv "$dest" "$backup"
    fi

    ln -s "$src" "$dest"
    info "Linked: $src -> $dest"
}

# TAKT global config dir for one environment (takt/work or takt/private).
# The dir also holds TAKT's managed SDKs and daemon state, so only these entries
# are written: config.yaml (linked, or copied for ~/.takt), runtime.yaml
# (generated from takt/common/targets.yaml + takt/<env>/profiles.yaml), facets/
# (linked) and workflows/*.yaml (copied: TAKT rejects symlinked workflows, and a
# symlinked workflows/ hides the builtins too).
install_takt_dir() {
    local dir="$1" env="$2" config_mode="$3"
    local deny=""
    [ "$env" = work ] && deny="--deny opencode --deny openrouter"

    mkdir -p "$dir/workflows"
    if [ "$config_mode" = link ]; then
        create_link "$DOTFILES_DIR/takt/$env/config.yaml" "$dir/config.yaml"
    else
        [ -L "$dir/config.yaml" ] && rm "$dir/config.yaml"
        cp "$DOTFILES_DIR/takt/$env/config.yaml" "$dir/config.yaml"
        info "Copied: takt/$env/config.yaml -> $dir/config.yaml"
    fi
    [ -L "$dir/runtime.yaml" ] && rm "$dir/runtime.yaml"
    # shellcheck disable=SC2086
    python3 "$DOTFILES_DIR/takt/build-runtime.py" --env "$env" $deny -o "$dir/runtime.yaml"
    info "Generated: $dir/runtime.yaml ($env)"
    create_link "$DOTFILES_DIR/takt/common/facets" "$dir/facets"
    for workflow in "$DOTFILES_DIR"/takt/common/workflows/*.yaml; do
        [ -e "$workflow" ] || continue
        cp "$workflow" "$dir/workflows/"
        info "Copied workflow: $dir/workflows/$(basename "$workflow")"
    done
    for sdk in claude-sdk codex; do
        [ -d "$dir/$sdk" ] || warn "$dir has no $sdk runtime: TAKT_CONFIG_DIR=$dir /opt/homebrew/bin/takt install $sdk"
    done
    if [ "$env" = work ] && [ -e "$dir/opencode" ]; then
        error "$dir/opencode exists: remove it (OpenCode must not be installed for work)"
        return 1
    fi
}

install_agent_board_core() {
    local crate="$DOTFILES_DIR/crates/agent-board-core"
    local destination="$HOME/.local/bin"
    local temporary
    if ! command -v cargo >/dev/null 2>&1; then
        warn "cargo unavailable; skipping agent-board-core build"
        return
    fi
    if ! CARGO_TARGET_DIR="$crate/target" cargo build --release --locked --manifest-path "$crate/Cargo.toml"; then
        warn "Could not build agent-board-core"
        return
    fi
    if ! mkdir -p "$destination" || ! temporary="$(mktemp "$destination/.agent-board-core.XXXXXX")"; then
        warn "Could not prepare agent-board-core installation"
        return
    fi
    if install -m 755 "$crate/target/release/agent-board-core" "$temporary" &&
        mv -f "$temporary" "$destination/agent-board-core"; then
        info "Installed agent-board-core at $destination/agent-board-core"
    else
        rm -f "$temporary" || true
        warn "Could not install agent-board-core"
    fi
}

main() {
    echo "========================================"
    echo "  Dotfiles Installation Script"
    echo "========================================"
    echo ""

    # ~/.config directory links
    create_link "$DOTFILES_DIR/aerospace" "$HOME/.config/aerospace"
    create_link "$DOTFILES_DIR/nvim" "$HOME/.config/nvim"
    create_link "$DOTFILES_DIR/wezterm" "$HOME/.config/wezterm"
    create_link "$DOTFILES_DIR/yazi" "$HOME/.config/yazi"
    create_link "$DOTFILES_DIR/herdr" "$HOME/.config/herdr"
    create_link "$DOTFILES_DIR/karabiner" "$HOME/.config/karabiner"
    create_link "$DOTFILES_DIR/starship.toml" "$HOME/.config/starship.toml"

    # F1-F12 を標準のファンクションキーとして扱う (Karabiner の Function keys タブの設定もこれを読む)
    defaults write -g com.apple.keyboard.fnState -bool true
    info "Set F1-F12 as standard function keys"

    # Zed configuration (~/.config/zed には prompts/ の LMDB が入るためファイル単位でリンク)
    create_link "$DOTFILES_DIR/zed/settings.json" "$HOME/.config/zed/settings.json"
    create_link "$DOTFILES_DIR/zed/keymap.json" "$HOME/.config/zed/keymap.json"

    # TAKT: one global config dir per environment (see takt/README.md).
    # bin/takt picks ~/.takt-work or ~/.takt-private per project; ~/.takt is
    # used only when takt starts without the wrapper, and gets a COPY of the work
    # settings so nothing written there reaches the dotfiles sources.
    install_takt_dir "$HOME/.takt-work" work link
    install_takt_dir "$HOME/.takt-private" private link
    install_takt_dir "$HOME/.takt" work copy
    # takt wrapper: picks the TAKT environment (work / private) and writes agora's
    # design knowledge as a policy before `takt run` in projects with
    # .takt/agora.conf. ~/.local/bin comes before Homebrew in PATH.
    create_link "$DOTFILES_DIR/bin/takt" "$HOME/.local/bin/takt"
    # takt-wt: runs a TAKT task inside a worktree cut beforehand, with git operations off.
    create_link "$DOTFILES_DIR/bin/takt-wt" "$HOME/.local/bin/takt-wt"
    # agent-task: starts an agent in a task worktree from an Orca root terminal.
    create_link "$DOTFILES_DIR/bin/agent-task" "$HOME/.local/bin/agent-task"

    # Claude Code configuration (selective symlinks to ~/.claude/)
    create_link "$DOTFILES_DIR/claude/home/settings.json" "$HOME/.claude/settings.json"
    create_link "$DOTFILES_DIR/claude/home/keybindings.json" "$HOME/.claude/keybindings.json"
    create_link "$DOTFILES_DIR/claude/home/CLAUDE.md" "$HOME/.claude/CLAUDE.md"
    create_link "$DOTFILES_DIR/claude/home/statusline.sh" "$HOME/.claude/statusline.sh"

    # Claude Code home-level skills
    if [ -d "$DOTFILES_DIR/claude/home/skills" ]; then
        for skill_dir in "$DOTFILES_DIR/claude/home/skills"/*/; do
            if [ -d "$skill_dir" ]; then
                skill_name="$(basename "$skill_dir")"
                create_link "$skill_dir" "$HOME/.claude/skills/$skill_name"
            fi
        done
    fi

    # Claude Code hooks (~/.claude/hooks には herdr が入れるフックもあるためファイル単位でリンク)
    if [ -d "$DOTFILES_DIR/claude/home/hooks" ]; then
        mkdir -p "$HOME/.claude/hooks"
        for hook_file in "$DOTFILES_DIR/claude/home/hooks"/*; do
            if [ -f "$hook_file" ]; then
                create_link "$hook_file" "$HOME/.claude/hooks/$(basename "$hook_file")"
            fi
        done
    fi

    # Claude Code home-level agents
    if [ -d "$DOTFILES_DIR/claude/home/agents" ]; then
        for agent_dir in "$DOTFILES_DIR/claude/home/agents"/*/; do
            if [ -d "$agent_dir" ]; then
                agent_name="$(basename "$agent_dir")"
                create_link "$agent_dir" "$HOME/.claude/agents/$agent_name"
            fi
        done
    fi

    echo ""
    info "Claude templates available at: $DOTFILES_DIR/claude/templates/"
    info "  Use /install-template skill to install templates to your projects"

    echo ""
    if command -v cargo >/dev/null 2>&1; then
        local crate="$DOTFILES_DIR/tui/agent-dashboard"
        if ! ( cd "$crate" && CARGO_TARGET_DIR="$crate/target" cargo build --release --locked --manifest-path "$crate/Cargo.toml" ); then
            warn "Could not build agent-dashboard"
        fi
    else
        warn "cargo unavailable; skipping agent-dashboard build"
    fi

    install_agent_board_core

    echo "========================================"
    echo "  Installation Complete!"
    echo "========================================"
}

main "$@"
