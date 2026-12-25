# GPFS-persisted Zsh configuration (fast startup, 100% compatible with init_cc / append_bash.txt)

# 1. Reuse shared environment variables, PATH, proxy, AQ_USER, ducx/dmax/lshrun from append_bash.txt
for __hb_base in \
  /data/shared-alt/<USER> \
  /data/shared/<USER>; do
  if [[ -r "$__hb_base/append_bash.txt" ]]; then
    source "$__hb_base/append_bash.txt"
    __ZSH_BASE_DIR="$__hb_base"
    break
  fi
done
unset __hb_base

# 2. History (persisted on GPFS, shared across panes/tabs)
HISTFILE="${__ZSH_BASE_DIR:-$HOME}/zsh/zsh_history"
HISTSIZE=50000
SAVEHIST=50000
setopt APPEND_HISTORY INC_APPEND_HISTORY SHARE_HISTORY
setopt HIST_IGNORE_DUPS HIST_IGNORE_ALL_DUPS HIST_IGNORE_SPACE HIST_REDUCE_BLANKS HIST_FIND_NO_DUPS
setopt AUTO_CD INTERACTIVE_COMMENTS NO_BEEP

# 3. Emacs keybindings & comfortable navigation
bindkey -e
bindkey '^[[A' history-beginning-search-backward
bindkey '^[[B' history-beginning-search-forward
bindkey '^[OA' history-beginning-search-backward
bindkey '^[OB' history-beginning-search-forward
bindkey '^[[1;3D' backward-word
bindkey '^[[1;3C' forward-word
bindkey '^[b' backward-word
bindkey '^[f' forward-word
bindkey '^[[3~' delete-char
bindkey '^[[H' beginning-of-line
bindkey '^[[F' end-of-line

# 4. Fast completion (dump cached in /tmp so GPFS isn't touched)
autoload -Uz compinit
__zcomp="/tmp/zcompdump-${USER:-root}-${ZSH_VERSION}"
if [[ -f "$__zcomp" ]]; then
  compinit -C -d "$__zcomp"
else
  compinit -d "$__zcomp"
fi
unset __zcomp
zstyle ':completion:*' matcher-list 'm:{a-zA-Z}={A-Za-z}'
zstyle ':completion:*' menu select
zstyle ':completion:*' list-colors "${(s.:.)LS_COLORS}"

# 5. Zero-cost Git branch reader (reads .git/HEAD directly, no subprocess lag on GPFS)
__zsh_git_branch() {
  local dir="$PWD" head ref
  while [[ "$dir" != "/" && -n "$dir" ]]; do
    if [[ -f "$dir/.git/HEAD" ]]; then
      head="$dir/.git/HEAD"
      break
    elif [[ -f "$dir/.git" ]]; then
      local gd
      gd=$(<"$dir/.git")
      gd="${gd#gitdir: }"
      [[ "$gd" != /* ]] && gd="$dir/$gd"
      [[ -f "$gd/HEAD" ]] && head="$gd/HEAD"
      break
    fi
    dir="${dir:h}"
  done
  [[ -z "$head" ]] && return
  ref=$(<"$head")
  if [[ "$ref" == ref:\ refs/heads/* ]]; then
    __GIT_BRANCH=" (${ref#ref: refs/heads/})"
  else
    __GIT_BRANCH=" (${ref:0:7})"
  fi
}

__zsh_precmd() {
  __GIT_BRANCH=""
  __zsh_git_branch
  (( $+functions[__herdr_clear_agent_status] )) && __herdr_clear_agent_status
}
precmd_functions=(${precmd_functions:#__zsh_precmd} __zsh_precmd)

# Clean 2-line prompt (no SIGWINCH cursor wrap issues)
setopt PROMPT_SUBST
PROMPT='[%F{green}%n%f@%F{magenta}%m%f %B%~%b%F{cyan}${__GIT_BRANCH}%f]
%F{green}%#%f '

# 6. Useful aliases
alias ll='ls -lh --color=auto'
alias la='ls -lah --color=auto'
alias gs='git status -sb'
alias gd='git diff'

# 7. fzf interactive history (Ctrl+R) & file search (Ctrl+T)
if command -v fzf >/dev/null 2>&1; then
  source <(fzf --zsh) 2>/dev/null || true
fi

# 8. zsh-autosuggestions (gray ghost suggestions, press -> or Ctrl+E to accept)
if [[ -r /usr/share/zsh-autosuggestions/zsh-autosuggestions.zsh ]]; then
  ZSH_AUTOSUGGEST_STRATEGY=(history completion)
  ZSH_AUTOSUGGEST_HIGHLIGHT_STYLE='fg=8'
  source /usr/share/zsh-autosuggestions/zsh-autosuggestions.zsh
fi

# 9. zsh-syntax-highlighting (must be sourced last)
if [[ -r /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh ]]; then
  source /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh
fi
