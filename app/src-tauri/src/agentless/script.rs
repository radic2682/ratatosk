//! The POSIX `sh` request loop that agentless mode runs on the server, and
//! the remote commands that start it.
//!
//! The loop never evaluates anything the client sends. A request names an
//! opcode from a fixed list; the loop maps it, through a `case` over literal
//! names, to one of the `S_o_*` functions below, whose command lines are fixed
//! text. Client data only ever reaches them as positional parameters, expanded
//! inside double quotes (`"$2"`), so no file name, branch name or message can
//! become shell syntax. Globbing is off (`set -f`) except in the two directory
//! listing ops. Whatever git might read as an option (a revision starting with
//! `-`) is refused by the client before a request is built, and paths always
//! follow `--`.
//!
//! Wire format (client → loop), one request at a time:
//!
//! ```text
//! Q <op> <nargs> <payload bytes>\n
//! <arg>\n            × nargs: "=" + text (bytes 0x20..0x7e except "\")
//!                    or "%" + text with "\\" and "\0ooo" escapes (printf %b)
//! <payload>          given to the op as its stdin (patches, messages)
//! ```
//!
//! Loop → client: `R <rc> <stdout bytes> <stderr bytes>\n` then both outputs.
//! Streaming ops instead send `P <n>\n<n bytes>` chunks of stderr while the
//! command runs, then `D\n`; the client answers `C\n` (cancel, any time
//! before) or `J\n` (join), and the loop finishes with an `E` line shaped like
//! `R`. Multi-part outputs (op functions using `S_pt`) are `<rc> <len>\n<len
//! bytes>` records, concatenated.

/// Opcodes answered with one `R` reply.
pub const OPS: &[&str] = &[
    "ping",
    "home",
    "ls",
    "scan",
    "open",
    "snap",
    "poll",
    "pollg",
    "revlist",
    "show",
    "meta",
    "detail",
    "status",
    "opst",
    "diffw",
    "diffr",
    "names",
    "cmp",
    "add",
    "addn",
    "addp",
    "unstage",
    "rmc",
    "rm",
    "apply",
    "discard",
    "cleanf",
    "co",
    "cotrack",
    "cob",
    "br",
    "brdel",
    "brmv",
    "reset",
    "lsu",
    "take",
    "tag",
    "taga",
    "tagd",
    "remote",
    "stash",
    "stashx",
    "stashclear",
    "revp",
    "cfg",
    "remotes",
    "hist",
    "blame",
    "blob",
    "wtblob",
    "tmpl",
    "ignore",
    "init",
];

/// Opcodes that stream progress and can be cancelled.
pub const STREAM_OPS: &[&str] = &[
    "commit", "merge", "pick", "rebase", "oper", "fetch", "pull", "push", "pushref", "pushdel",
    "clone",
];

/// Shared helpers. `S_pt` runs one command and emits its output as a
/// `<rc> <len>` record; `S_bg` runs the final git of a streaming op in the
/// background, remembering its pid so a cancel can stop exactly that git.
const HELPERS: &[&str] = &[
    r#"S_mk() { S_T=$(mktemp -d "${TMPDIR:-/tmp}/ratatosk-sh.XXXXXX" 2>/dev/null) && return 0; S_T="$HOME/.ratatosk/tmp.$$"; mkdir -p "$S_T" && chmod 700 "$S_T"; }"#,
    r#"S_end() { [ -n "$S_T" ] && rm -rf "$S_T"; }"#,
    r#"g() { git -c core.quotepath=off -c color.ui=never "$@"; }"#,
    r#"S_bg() { git -c core.quotepath=off -c color.ui=never "$@" <"$S_T/in" & S_g=$!; echo "$S_g" >"$S_T/pid"; [ -e "$S_T/cancel" ] && kill "$S_g" 2>/dev/null; wait "$S_g"; }"#,
    r#"S_x() { case $1 in "~") S_P=$HOME;; "~/"*) S_P=$HOME/${1#"~/"};; *) S_P=$1;; esac; }"#,
    r#"S_cd() { cd -- "$1" 2>/dev/null || { printf "cannot open directory\n%s\n" "$1" >&2; exit 97; }; }"#,
    r#"S_pt() { "$@" >"$S_T/p"; S_r=$?; S_n=$(wc -c <"$S_T/p"); printf "%s %s\n" "$S_r" "${S_n##* }"; cat "$S_T/p"; }"#,
    r#"S_isrepo() { [ -e "$1/.git" ] && return 0; case $1 in *.git) [ -f "$1/HEAD" ] && [ -d "$1/objects" ] && [ -d "$1/refs" ];; *) return 1;; esac; }"#,
    r#"S_DB="--no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ -U3""#,
    r#"S_fp() { g rev-parse -q --verify "$1^1" 2>/dev/null || g hash-object -t tree /dev/null; }"#,
    r#"S_rng() { S_C=; S_R1=; S_R2=; case $1 in c) S_C=--cached;; k) S_R1=$(S_fp "$2") || return 1; S_R2=$2;; r) S_R1=$2;; R) S_R1=$2; S_R2=$3;; *) return 1;; esac; }"#,
    r#"S_cdir() { ( cd -- "$(g rev-parse --git-common-dir)" && pwd -P ); }"#,
    r#"S_cnt() { ( cd -- "$(g rev-parse --show-toplevel)" && g ls-files | wc -l ); }"#,
    r#"S_ick() { cksum <"$(g rev-parse --git-path index)"; }"#,
    r#"S_opst() { S_gd=$(g rev-parse --absolute-git-dir) || return 1; for S_f in rebase-merge rebase-apply/rebasing rebase-apply/applying rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG; do [ -e "$S_gd/$S_f" ] && printf "%s\n" "$S_f"; done; return 0; }"#,
    r#"S_refs() { g for-each-ref "--format=%(objectname)^{} %(objectname) %(refname) %(upstream)" refs/heads refs/remotes refs/tags | g cat-file "--batch-check=%(objectname) %(objecttype) %(rest)"; }"#,
    r#"S_rq0() { g for-each-ref "--format=%(objectname) %(refname) %(upstream)" refs/heads refs/remotes refs/tags; }"#,
    r#"S_refsp() { S_rq0 >"$S_T/rq" || return 1; if [ "$1" != f ] && [ -f "$S_T/rq0" ] && [ "$(cat "$S_T/rqr" 2>/dev/null)" = "$PWD" ] && cmp -s "$S_T/rq" "$S_T/rq0"; then return 75; fi; mv -f "$S_T/rq" "$S_T/rq0" && printf "%s" "$PWD" >"$S_T/rqr"; sed "s/^\([0-9a-fA-F]*\) /\1^{} \1 /" "$S_T/rq0" | g cat-file "--batch-check=%(objectname) %(objecttype) %(rest)"; }"#,
    r#"S_rlo() { cat "$S_T/rl"; return "$(cat "$S_T/rlc" 2>/dev/null || echo 1)"; }"#,
    r#"S_snap() { S_pt S_refs; S_pt g symbolic-ref -q HEAD; S_pt g rev-parse -q --verify HEAD; S_pt g log -g -z "--format=%H %gs" refs/stash --; S_pt g config -z --get-regexp "^remote\..*\.url$"; }"#,
    r#"S_dtree() { if S_p=$(g rev-parse -q --verify "$1^1" 2>/dev/null); then g diff-tree -r -M -z --raw --numstat --no-commit-id --no-ext-diff "$S_p" "$1"; else g diff-tree -r -M -z --raw --numstat --no-commit-id --no-ext-diff --root "$1"; fi; }"#,
    r#"S_cap() { S_mx=$1; shift; "$@" | head -c "$S_mx"; }"#,
    // a background fetch fails instead of asking (server: git::never_ask)
    r#"S_quiet() { export GIT_ASKPASS= GCM_INTERACTIVE=never SSH_ASKPASS=false SSH_ASKPASS_REQUIRE=force; S_s=${GIT_SSH_COMMAND:-$(g config core.sshCommand)}; case ${S_s%% *} in "") [ -n "$GIT_SSH" ] || export GIT_SSH_COMMAND="ssh -o BatchMode=yes";; ssh|*/ssh) export GIT_SSH_COMMAND="$S_s -o BatchMode=yes";; esac; }"#,
    r#"S_wcc() { wc -c <"$1"; }"#,
];

/// One function per opcode. `$1` is the repository root for repo ops; every
/// other argument is data.
///
/// `discard`: a file only marked with `git add -N` is a new file; checking it
/// out would leave it empty, so it is untracked and then cleaned like one.
const OP_FUNCS: &[&str] = &[
    r#"S_o_ping() { :; }"#,
    r#"S_o_home() { set +f; for S_d in src code projects work repos git dev workspace; do [ -d "$HOME/$S_d" ] && printf "d%s\0" "$HOME/$S_d"; done; for S_d in "$HOME"/*; do [ -d "$S_d" ] && S_isrepo "$S_d" && printf "r%s\0" "$S_d"; done; printf "h%s\0" "$HOME"; }"#,
    r#"S_o_ls() { S_x "$1"; S_cd "$S_P"; set +f; printf "%s\0" "$(pwd -P)"; for S_e in * .[!.]* ..?*; do [ -e "$S_e" ] || [ -L "$S_e" ] || continue; if [ -d "$S_e" ]; then if S_isrepo "$S_e"; then S_t=r; else S_t=d; fi; else S_t=f; fi; printf "%s%s\0" "$S_t" "$S_e"; done; }"#,
    r#"S_o_scan() { S_x "$1"; S_cd "$S_P"; S_top=$(pwd -P); find "$S_top" -maxdepth "$2" "(" -name ".?*" ! -name .git -o -name node_modules -o -name target ")" -prune -o -name .git -print 2>/dev/null; return 0; }"#,
    r#"S_o_open() { S_x "$1"; S_cd "$S_P"; S_pt g rev-parse --is-bare-repository; S_pt g rev-parse --absolute-git-dir; S_pt S_cdir; S_pt g rev-parse --show-toplevel; S_pt S_cnt; }"#,
    r#"S_o_snap() { S_cd "$1"; S_snap; }"#,
    r#"S_o_poll() { S_cd "$1"; S_pt S_refsp "$2"; S_pt g symbolic-ref -q HEAD; S_pt g rev-parse -q --verify HEAD; S_pt g log -g -z "--format=%H %gs" refs/stash --; S_pt g config -z --get-regexp "^remote\..*\.url$"; S_pt g status --porcelain=v2 -z --untracked-files=all; S_pt g diff --numstat -z --no-ext-diff --no-renames; S_pt S_ick; }"#,
    r#"S_o_pollg() { S_cd "$1"; S_h=$(g rev-parse -q --verify HEAD); ( g rev-list --parents --timestamp --branches --remotes --tags ${S_h:+"$S_h"} >"$S_T/rl"; echo "$?" >"$S_T/rlc" ) & S_rl=$!; S_o_poll "$1" f; wait "$S_rl"; S_pt S_rlo; }"#,
    r#"S_o_revlist() { S_cd "$1"; case $2 in a) g rev-list --parents --author-date-order "--format=%at %ct" --stdin;; x) g rev-list --parents "--format=%at %ct" --stdin;; d) g rev-list --parents --timestamp --date-order --stdin;; *) g rev-list --parents --timestamp --stdin;; esac; }"#,
    r#"S_o_show() { S_cd "$1"; g log --no-walk=unsorted --stdin "--format=%x1e%H%x00%an%x00%ae%x00%at%x00%s"; }"#,
    r#"S_o_meta() { S_cd "$1"; g log --stdin "--format=%x1e%H%x00%an%x00%ae%x00%s"; }"#,
    r#"S_o_detail() { S_cd "$1"; S_pt g show -s "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ct%x00%B" "$2" --; S_pt S_dtree "$2"; }"#,
    r#"S_o_status() { S_cd "$1"; S_pt g status --porcelain=v2 -z --branch --untracked-files=all; S_pt g diff --numstat -z --no-ext-diff --no-renames; S_pt g diff --cached --numstat -z --no-ext-diff -M; S_pt S_opst; }"#,
    r#"S_o_opst() { S_cd "$1"; S_opst; }"#,
    r#"S_o_diffw() { S_cd "$1"; S_w=; [ "$2" = 1 ] && S_w=-w; S_f=$3; if [ -z "$(g ls-files -- ":(literal)$S_f")" ]; then [ -d "$S_f" ] && exit 3; [ -e "$S_f" ] || [ -L "$S_f" ] || exit 4; printf "u\n"; S_pt g diff $S_DB $S_w --no-index -- /dev/null "$S_f"; elif [ -n "$(g ls-files -u -- ":(literal)$S_f")" ]; then printf "c\n"; S_pt g diff $S_DB $S_w -2 -- ":(literal)$S_f"; else printf "t\n"; S_pt g diff $S_DB $S_w -- ":(literal)$S_f"; fi; }"#,
    r#"S_o_diffr() { S_cd "$1"; S_w=; [ "$5" = 1 ] && S_w=-w; S_rng "$2" "$3" "$4" || exit 2; g diff $S_DB $S_w -M $S_C ${S_R1:+"$S_R1"} ${S_R2:+"$S_R2"} -- ":(literal)$6" ${7:+":(literal)$7"}; }"#,
    r#"S_o_names() { S_cd "$1"; S_rng "$2" "$3" "$4" || exit 2; g diff --name-status -z -M --no-ext-diff $S_C ${S_R1:+"$S_R1"} ${S_R2:+"$S_R2"} --; }"#,
    r#"S_o_cmp() { S_cd "$1"; g diff --raw --numstat -z -M --no-ext-diff --no-textconv "$2" ${3:+"$3"} --; }"#,
    r#"S_o_add() { S_cd "$1"; shift; g add -A -- "$@"; }"#,
    r#"S_o_addn() { S_cd "$1"; shift; g add -N -- "$@"; }"#,
    r#"S_o_addp() { S_cd "$1"; shift; g add -- "$@"; }"#,
    r#"S_o_unstage() { S_cd "$1"; shift; if g rev-parse -q --verify HEAD >/dev/null; then g reset -q HEAD -- "$@"; S_r=$?; [ "$S_r" -le 1 ] && return 0; return "$S_r"; else g rm --cached -r -f -q --ignore-unmatch -- "$@"; fi; }"#,
    r#"S_o_rmc() { S_cd "$1"; shift; g rm --cached -q -- "$@"; }"#,
    r#"S_o_rm() { S_cd "$1"; shift; g rm -q -- "$@"; }"#,
    r#"S_o_apply() { S_cd "$1"; S_c=$2; S_v=$3; S_n=$4; set -- apply --whitespace=nowarn; [ "$S_c" = 1 ] && set -- "$@" --cached; [ "$S_v" = 1 ] && set -- "$@" -R; [ "$S_n" = 1 ] && set -- "$@" --recount; g "$@" -; }"#,
    r#"S_o_discard() { S_cd "$1"; shift; S_a=$(g diff --name-only --no-ext-diff --diff-filter=A); for S_f; do if [ -n "$S_a" ] && [ ! -d "${S_f#":(literal)"}" ] && [ -n "$(g diff --name-only --no-ext-diff --diff-filter=A -- "$S_f")" ]; then g rm --cached -q -- "$S_f" || return 1; elif [ -n "$(g ls-files -- "$S_f")" ]; then g checkout -q -- "$S_f" || return 1; fi; done; g clean -f -d -q -- "$@"; }"#,
    r#"S_o_cleanf() { S_cd "$1"; shift; g clean -f -q -- "$@"; }"#,
    r#"S_o_commit() { S_cd "$1"; S_am=$2; S_so=$3; S_nv=$4; S_ne=$5; S_sg=$6; set -- commit; [ "$S_am" = 1 ] && set -- "$@" --amend; [ "$S_so" = 1 ] && set -- "$@" --signoff; [ "$S_nv" = 1 ] && set -- "$@" --no-verify; [ "$S_sg" = y ] && set -- "$@" -S; [ "$S_sg" = n ] && set -- "$@" --no-gpg-sign; if [ "$S_ne" = 1 ]; then S_bg "$@" --no-edit; else S_bg "$@" -F -; fi; }"#,
    r#"S_o_co() { S_cd "$1"; g checkout -q "$2" --; }"#,
    r#"S_o_cotrack() { S_cd "$1"; g checkout -q -b "$2" --track "$3"; }"#,
    r#"S_o_cob() { S_cd "$1"; g checkout -q -b "$2" ${3:+"$3"}; }"#,
    r#"S_o_br() { S_cd "$1"; g branch "$2" ${3:+"$3"}; }"#,
    r#"S_o_brdel() { S_cd "$1"; if [ "$3" = 1 ]; then g branch -D "$2"; else g branch -d "$2"; fi; }"#,
    r#"S_o_brmv() { S_cd "$1"; g branch -m "$2" "$3"; }"#,
    r#"S_o_merge() { S_cd "$1"; S_bg merge --progress --no-edit "$2"; }"#,
    r#"S_o_pick() { S_cd "$1"; S_s=$2; S_v=$3; S_c=$(g rev-list --parents -n1 "$S_s" -- | wc -w); if [ "$S_v" = 1 ]; then set -- revert --no-edit; else set -- cherry-pick; fi; [ "${S_c##* }" -gt 2 ] && set -- "$@" -m 1; S_bg "$@" "$S_s"; }"#,
    r#"S_o_reset() { S_cd "$1"; case $3 in s) S_m=--soft;; m) S_m=--mixed;; h) S_m=--hard;; *) return 2;; esac; g reset -q $S_m "$2" --; S_r=$?; [ "$S_r" = 1 ] && [ "$3" = m ] && return 0; return "$S_r"; }"#,
    r#"S_o_rebase() { S_cd "$1"; S_bg -c core.editor=true rebase "$2"; }"#,
    r#"S_o_oper() { S_cd "$1"; case $2:$3 in merge:abort) S_bg merge --abort;; merge:continue) S_bg -c core.editor=true commit --no-edit --cleanup=strip;; rebase:abort|rebase:continue|rebase:skip|cherry-pick:abort|cherry-pick:continue|cherry-pick:skip|revert:abort|revert:continue|revert:skip|am:abort|am:continue|am:skip) S_bg -c core.editor=true "$2" "--$3";; bisect:abort) S_bg bisect reset;; *) return 2;; esac; }"#,
    r#"S_o_lsu() { S_cd "$1"; g ls-files -u -z -- "$2"; }"#,
    r#"S_o_take() { S_cd "$1"; case $2 in ours) S_s=--ours;; theirs) S_s=--theirs;; *) return 2;; esac; g checkout $S_s -- "$3" && g add -- "$3"; }"#,
    r#"S_o_tag() { S_cd "$1"; g tag "$2" "$3"; }"#,
    r#"S_o_taga() { S_cd "$1"; g tag -a --cleanup=whitespace -F - "$2" "$3"; }"#,
    r#"S_o_tagd() { S_cd "$1"; g tag -d "$2"; }"#,
    r#"S_o_remote() { S_cd "$1"; case $2 in add) g remote add "$3" "$4";; remove) g remote remove "$3";; rename) g remote rename "$3" "$4";; set-url) g remote set-url "$3" "$4";; *) return 2;; esac; }"#,
    r#"S_o_stash() { S_cd "$1"; S_u=; [ "$2" = 1 ] && S_u=--include-untracked; S_m=$3; S_hp=$4; shift 4; if [ -n "$S_m" ]; then g stash push $S_u -m "$S_m" ${S_hp:+--} "$@"; else g stash push $S_u ${S_hp:+--} "$@"; fi; }"#,
    r#"S_o_stashx() { S_cd "$1"; case $2 in apply|pop|drop) g stash "$2" "stash@{$3}";; *) return 2;; esac; }"#,
    r#"S_o_stashclear() { S_cd "$1"; g stash clear; }"#,
    r#"S_o_revp() { S_cd "$1"; g rev-parse --verify -q "$2"; }"#,
    r#"S_o_cfg() { S_cd "$1"; g config --get "$2"; }"#,
    r#"S_o_remotes() { S_cd "$1"; g remote; }"#,
    r#"S_o_hist() { S_cd "$1"; g log --follow -z --name-only --no-color "--format=%x1e%H%x1f%an%x1f%at%x1f%s" "-n$2" -- "$3"; }"#,
    r#"S_o_blame() { S_cd "$1"; g blame --porcelain ${2:+"$2"} -- "$3"; }"#,
    r#"S_o_blob() { S_cd "$1"; S_pt g cat-file -s "$2"; S_pt S_cap "$3" g cat-file blob "$2"; }"#,
    r#"S_o_wtblob() { S_cd "$1"; S_root=$(pwd -P); S_f=$2; [ -L "$S_f" ] && exit 5; [ -f "$S_f" ] || exit 4; S_d=$(cd -- "$(dirname -- "$S_f")" && pwd -P) || exit 4; case $S_d/ in "$S_root"/*) ;; *) exit 5;; esac; S_pt S_wcc "$S_f"; S_pt S_cap "$3" cat -- "$S_f"; }"#,
    r#"S_o_tmpl() { S_cd "$1"; S_t=$(g config --get commit.template) || return 0; case $S_t in "~") S_t=$HOME;; "~/"*) S_t=$HOME/${S_t#"~/"};; /*) ;; *) S_t=./$S_t;; esac; [ -f "$S_t" ] || return 0; head -c 65536 "$S_t"; }"#,
    r#"S_o_ignore() { S_cd "$1"; if [ -f .gitignore ] && grep -qxF -e "$2" .gitignore; then printf "already\n"; return 0; fi; if [ -s .gitignore ] && [ -n "$(tail -c 1 .gitignore)" ]; then printf "\n" >>.gitignore; fi; printf "%s\n" "$2" >>.gitignore; }"#,
    r#"S_o_fetch() { S_cd "$1"; S_p=$2; S_q=$3; S_rm=$4; shift 4; [ "$S_q" = 1 ] && S_quiet; if [ -z "$S_rm" ]; then set -- --all; elif [ "$#" -gt 0 ]; then set -- -- "$S_rm" "$@"; else set -- "$S_rm"; fi; [ "$S_p" = 1 ] && set -- --prune "$@"; S_bg fetch --progress "$@"; }"#,
    r#"S_o_pull() { S_cd "$1"; case $2 in d) S_m=;; f) S_m=--ff-only;; m) S_m=--no-rebase;; r) S_m=--rebase;; *) return 2;; esac; S_bg pull --progress --no-edit $S_m; }"#,
    r#"S_o_push() { S_cd "$1"; S_f=$2; S_fi=$3; S_t=$4; S_u=$5; S_rm=$6; S_rs=$7; set -- push --progress; [ "$S_f" = 1 ] && set -- "$@" --force-with-lease; [ "$S_fi" = 1 ] && set -- "$@" --force-if-includes; [ "$S_t" = 1 ] && set -- "$@" --follow-tags; [ "$S_u" = 1 ] && set -- "$@" -u; [ -n "$S_rm" ] && set -- "$@" "$S_rm"; [ -n "$S_rs" ] && set -- "$@" "$S_rs"; S_bg "$@"; }"#,
    r#"S_o_pushref() { S_cd "$1"; S_bg push --progress "$2" "$3"; }"#,
    r#"S_o_pushdel() { S_cd "$1"; S_bg push --progress "$2" --delete "refs/heads/$3"; }"#,
    r#"S_o_clone() { cd -- "$HOME" 2>/dev/null || cd /; S_x "$2"; case $S_P in /*) ;; *) S_P=$HOME/$S_P;; esac; if [ -e "$S_P" ]; then printf "%s already exists\n" "$S_P" >&2; return 3; fi; printf "%s\n" "$S_P"; S_bg clone --progress -- "$1" "$S_P"; }"#,
    r#"S_o_init() { cd -- "$HOME" 2>/dev/null || cd /; S_x "$1"; case $S_P in /*) ;; *) S_P=$HOME/$S_P;; esac; g init -q -- "$S_P" && printf "%s\n" "$S_P"; }"#,
];

/// Watchdog: a dropped network can leave the loop waiting for input for
/// hours (until TCP keepalive). The client sends something at least every
/// 30 s (a `ping` op when idle). Every tick (30 s, `RATATOSK_SH_IDLE_TICK`
/// for tests) the watchdog clears the `alive` mark each request leaves; after
/// four ticks in a row without one, and no op running, it ends the loop (its
/// EXIT trap removes the temp dir). No timestamps, so plain POSIX tools do.
const WATCHDOG: &str = r#"S_wd() { S_me=$$; S_wt=${RATATOSK_SH_IDLE_TICK:-30}; ( S_s=0; while sleep "$S_wt"; do [ -d "$S_T" ] || exit 0; if [ -e "$S_T/alive" ] || [ -e "$S_T/busy" ]; then rm -f "$S_T/alive"; S_s=0; else S_s=$((S_s + 1)); fi; if [ "$S_s" -ge 4 ]; then kill "$S_me" 2>/dev/null; exit 0; fi; done ) </dev/null >/dev/null 2>&1 & }"#;

/// Reads one request: header, arguments (into `"$@"`), payload (into `$S_T/in`).
const READ_REQUEST: &str = r#"S_rq() { IFS=" " read -r S_k S_op S_na S_pl S_xx || exit 0; [ "$S_k" = Q ] || exit 95; case $S_na in ""|*[!0-9]*) exit 95;; esac; case $S_pl in ""|*[!0-9]*) exit 95;; esac; }"#;

/// Sends `R`/`E` replies from the captured outputs.
const REPLY: &str = r#"S_rp() { S_o=$(wc -c <"$S_T/o"); S_e=$(wc -c <"$S_T/e"); printf "%s %s %s %s\n" "$1" "$2" "${S_o##* }" "${S_e##* }"; cat "$S_T/o" "$S_T/e"; }"#;

/// Streams `$S_T/e` as `P` chunks until the job's exit code file appears.
const STREAM_POLL: &str = r#"S_sp() { S_n=0; while :; do S_d=0; [ -e "$S_T/rc" ] && S_d=1; S_s=$(wc -c <"$S_T/e"); S_s=${S_s##* }; if [ "$S_s" -gt "$S_n" ]; then printf "P %s\n" $((S_s - S_n)); tail -c +$((S_n + 1)) "$S_T/e" | head -c $((S_s - S_n)); S_n=$S_s; fi; [ "$S_d" = 1 ] && break; sleep 0.2 2>/dev/null || sleep 1; done; printf "D\n"; }"#;

/// Runs one streaming op: the job, the chunk poller, then waits for `C`/`J`.
const STREAM_RUN: &str = r#"S_st() { rm -f "$S_T/rc" "$S_T/pid" "$S_T/cancel"; : >"$S_T/e"; ( ( S_o_$S_op "$@" ) <"$S_T/in" >"$S_T/o" 2>"$S_T/e"; echo "$?" >"$S_T/rc" ) & S_j=$!; S_sp & S_q=$!; while :; do IFS= read -r S_c || { [ -s "$S_T/pid" ] && kill "$(cat "$S_T/pid")" 2>/dev/null; exit 0; }; case $S_c in C) : >"$S_T/cancel"; [ -s "$S_T/pid" ] && kill "$(cat "$S_T/pid")" 2>/dev/null;; J) break;; esac; done; wait "$S_q"; wait "$S_j"; S_r=$(cat "$S_T/rc" 2>/dev/null); S_rp E "${S_r:-1}"; }"#;

fn dispatch() -> String {
    format!(
        r#"S_dp() {{ : >"$S_T/busy"; S_dq "$@"; rm -f "$S_T/busy"; : >"$S_T/alive"; }}; S_dq() {{ case $S_op in {normal}) ( S_o_$S_op "$@" ) <"$S_T/in" >"$S_T/o" 2>"$S_T/e"; S_rp R "$?";; {stream}) S_st "$@";; *) : >"$S_T/o"; printf "unknown op\n" >"$S_T/e"; S_rp R 127;; esac; }}"#,
        normal = OPS.join("|"),
        stream = STREAM_OPS.join("|"),
    )
}

/// The loop itself. Prints `RATATOSK_SH 1 <os> <arch>` once ready.
const MAIN: &str = r#"S_main() { set -f; export LC_ALL=C LANGUAGE=C GIT_TERMINAL_PROMPT=0 GIT_EDITOR=true GIT_SEQUENCE_EDITOR=true GIT_MERGE_AUTOEDIT=no GIT_PAGER=cat PAGER=cat GIT_OPTIONAL_LOCKS=0; unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_ICASE_PATHSPECS; S_mk || { echo "RATATOSK_SH_FAIL tmp"; exit 96; }; trap S_end EXIT; trap "exit 1" HUP INT TERM; : >"$S_T/alive"; S_wd; command -v git >/dev/null 2>&1 || { echo "RATATOSK_SH_FAIL git"; exit 94; }; printf "RATATOSK_SH 1 %s %s %s\n" "$(uname -s)" "$(uname -m)" "$(git --version 2>/dev/null)"; while :; do S_rq; set --; S_i=0; while [ "$S_i" -lt "$S_na" ]; do IFS= read -r S_a || exit 0; case $S_a in =*) S_a=${S_a#=};; %*) S_a=$(printf "%bx" "${S_a#%}"); S_a=${S_a%x};; *) exit 95;; esac; set -- "$@" "$S_a"; S_i=$((S_i + 1)); done; if [ "$S_pl" -gt 0 ]; then head -c "$S_pl" >"$S_T/in" || exit 0; else : >"$S_T/in"; fi; S_dp "$@"; done; }"#;

/// Function definitions of the loop, one line, no single quotes.
pub fn loop_definitions() -> String {
    let mut parts: Vec<String> = HELPERS.iter().map(|s| s.to_string()).collect();
    parts.extend(OP_FUNCS.iter().map(|s| s.to_string()));
    parts.push(WATCHDOG.into());
    parts.push(READ_REQUEST.into());
    parts.push(REPLY.into());
    parts.push(STREAM_POLL.into());
    parts.push(STREAM_RUN.into());
    parts.push(dispatch());
    parts.push(MAIN.into());
    parts.join("; ")
}

/// Reads the loop script the client sends after `RATATOSK_AGENTLESS`
/// (`<length>\n<script>`, see [`loop_payload`]) and runs it. The script is
/// the app's own, sent over the session like the agent binary is; keeping it
/// off the command line keeps that short (Windows caps it at 32K).
const LOAD: &str = r#"IFS= read -r S_n || exit 0; expr "x$S_n" : "x[0-9][0-9]*$" >/dev/null || exit 95; eval "$(head -c "$S_n")""#;

/// Remote command for agentless mode: announce, then load and run the loop.
/// The empty line first is for a login script, see `bootstrap_command`.
pub fn loop_command() -> String {
    format!("sh -c 'echo; echo RATATOSK_AGENTLESS chosen; {LOAD}'")
}

/// What the client writes after `RATATOSK_AGENTLESS`: the loop, as one line.
pub fn loop_payload() -> Vec<u8> {
    let script = format!("{}; S_main\n", loop_definitions());
    let mut out = format!("{}\n", script.len()).into_bytes();
    out.extend_from_slice(script.as_bytes());
    out
}

/// Turns the agent bootstrap (`session::bootstrap_command`) into "auto":
/// every place where the upload or the binary cannot work falls back to the
/// loop in the same ssh session (one login, one OTP), announced by
/// `RATATOSK_AGENTLESS <reason>`. `None` when the bootstrap no longer has the
/// shape these edits expect (a test keeps them in step).
///
/// Fallbacks: the version directory cannot be created (`mkdir`), the upload
/// cannot be written (`write`; the rest of the upload is drained so it is
/// never read as requests), no checksum tool (`nosum`), the client has no
/// binary for this machine (it sends `agentless` instead of a size:
/// `noarch`), installing fails (`install`), or the binary does not run
/// (`--version` fails: noexec home, exec policy; `noexec`). A checksum
/// mismatch stays an error: that is corruption, not policy.
pub fn auto_bootstrap_command(agent_bootstrap: &str) -> Option<String> {
    let inner = agent_bootstrap
        .strip_prefix("sh -c '")?
        .strip_suffix('\'')?;
    let edits: [(&str, &str); 6] = [
        (
            r#"then echo RATATOSK_READY; exec "$B" serve; fi; fi"#,
            r#"then S_try; fi; fi"#,
        ),
        (
            r#"IFS= read -r SIZE; IFS= read -r SUM"#,
            r#"IFS= read -r SIZE; if [ "$SIZE" = agentless ]; then S_fall noarch; fi; IFS= read -r SUM"#,
        ),
        (
            r#"mkdir -p "$D" || exit 90"#,
            r#"mkdir -p "$D" || { head -c "$SIZE" >/dev/null; S_fall mkdir; }"#,
        ),
        (
            r#"head -c "$SIZE" > "$T" || { rm -f "$T"; exit 90; }"#,
            r#"head -c "$SIZE" | { cat > "$T" || { cat >/dev/null; false; }; } || { rm -f "$T"; S_fall write; }"#,
        ),
        (
            r#"h "$T"; if [ -z "$H" ]; then rm -f "$T"; exit 92; fi"#,
            r#"h "$T"; if [ -z "$H" ]; then rm -f "$T"; S_fall nosum; fi"#,
        ),
        (
            r#"chmod 755 "$T" && mv -f "$T" "$B" && echo RATATOSK_READY && exec "$B" serve"#,
            r#"{ chmod 755 "$T" && mv -f "$T" "$B"; } || { rm -f "$T"; S_fall install; }; S_try"#,
        ),
    ];
    let mut script = inner.to_string();
    for (from, to) in edits {
        if script.matches(from).count() != 1 {
            return None;
        }
        script = script.replacen(from, to, 1);
    }
    let fallback = [
        format!(r#"S_fall() {{ [ -n "$M" ] && umask "$M"; echo "RATATOSK_AGENTLESS $1"; {LOAD}; exit 0; }}"#),
        r#"S_try() { if "$B" --version >/dev/null 2>&1; then echo RATATOSK_READY; exec "$B" serve; fi; S_fall noexec; }"#.to_string(),
    ];
    Some(format!("sh -c '{}; {}'", fallback.join("; "), script))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_opcode_has_exactly_one_function() {
        let defs = loop_definitions();
        for op in OPS.iter().chain(STREAM_OPS) {
            let f = format!("S_o_{op}() {{");
            assert_eq!(defs.matches(&f).count(), 1, "{op}");
        }
        let n = defs.matches("S_o_").count();
        // each function: its definition, plus the two dispatch call sites
        let defined = OP_FUNCS.len();
        assert_eq!(defined, OPS.len() + STREAM_OPS.len());
        assert!(n >= defined);
        let all: Vec<&str> = OPS.iter().chain(STREAM_OPS).copied().collect();
        let mut sorted = all.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), all.len(), "duplicate opcode");
        for op in &all {
            assert!(op.bytes().all(|b| b.is_ascii_lowercase()), "{op}");
        }
    }

    #[test]
    fn the_loop_is_one_line_and_sent_with_its_length() {
        let cmd = loop_command();
        let inner = &cmd[7..cmd.len() - 1];
        assert!(!inner.contains('\''));
        assert!(!inner.contains('\n'));
        assert!(cmd.len() < 300, "the command line stays short");
        let payload = loop_payload();
        let nl = payload.iter().position(|&b| b == b'\n').unwrap();
        let len: usize = std::str::from_utf8(&payload[..nl])
            .unwrap()
            .parse()
            .unwrap();
        let script = &payload[nl + 1..];
        assert_eq!(script.len(), len);
        assert_eq!(script.iter().filter(|&&b| b == b'\n').count(), 1);
        assert!(script.ends_with(b"; S_main\n"));
        // the loop itself never evaluates anything
        assert!(!String::from_utf8_lossy(script).contains("eval"));
    }

    #[test]
    fn stream_ops_end_in_the_background_runner() {
        for op in STREAM_OPS {
            let f = OP_FUNCS
                .iter()
                .find(|f| f.starts_with(&format!("S_o_{op}() {{")))
                .unwrap();
            assert!(f.contains("S_bg "), "{op} must run its git through S_bg");
        }
        for op in OPS {
            let f = OP_FUNCS
                .iter()
                .find(|f| f.starts_with(&format!("S_o_{op}() {{")))
                .unwrap();
            assert!(!f.contains("S_bg "), "{op} is not a streaming op");
        }
    }

    /// Runs `S_o_fetch` in `sh` with `S_bg` stubbed to print its argv, one per line.
    /// None when no `sh` is on PATH (plain Windows).
    fn fetch_argv(args: &[&str]) -> Option<Vec<String>> {
        let f = OP_FUNCS
            .iter()
            .find(|f| f.starts_with("S_o_fetch() {"))
            .unwrap();
        let script =
            format!("S_cd() {{ :; }}; S_bg() {{ printf '%s\\n' \"$@\"; }}; {f}; S_o_fetch \"$@\"");
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            .arg("sh")
            .args(args)
            .output()
            .ok()?;
        assert!(out.status.success());
        Some(
            String::from_utf8(out.stdout)
                .unwrap()
                .lines()
                .map(String::from)
                .collect(),
        )
    }

    #[test]
    fn a_background_fetch_never_asks() {
        let quiet = HELPERS.iter().find(|f| f.starts_with("S_quiet()")).unwrap();
        for (config, own, want) in [
            ("", "", "ssh -o BatchMode=yes"),
            ("ssh -i k", "", "ssh -i k -o BatchMode=yes"),
            ("x", "/usr/bin/ssh -v", "/usr/bin/ssh -v -o BatchMode=yes"),
            ("my-wrapper", "", ""),
        ] {
            let script = format!(
                "g() {{ echo \"$C\"; }}; {quiet}; S_quiet; echo \"$GIT_SSH_COMMAND|${{GIT_ASKPASS-unset}}|$SSH_ASKPASS\""
            );
            let Ok(out) = std::process::Command::new("sh")
                .args(["-c", &script])
                .env("C", config)
                .env("GIT_SSH_COMMAND", own)
                .env_remove("GIT_SSH")
                .output()
            else {
                return;
            };
            assert_eq!(
                String::from_utf8_lossy(&out.stdout).trim(),
                format!("{want}||false")
            );
        }
    }

    #[test]
    fn fetch_passes_refspecs_as_separate_words() {
        let Some(all) = fetch_argv(&["/r", "1", "0", ""]) else {
            return;
        };
        assert_eq!(all, ["fetch", "--progress", "--prune", "--all"]);
        let one = fetch_argv(&["/r", "0", "0", "origin"]).unwrap();
        assert_eq!(one, ["fetch", "--progress", "origin"]);
        let spec = "+refs/pull/7/head:refs/remotes/origin/pr/7";
        let hostile = "refs/heads/$(touch x) `y` *:refs/heads/z";
        let with = fetch_argv(&["/r", "1", "0", "origin", spec, hostile]).unwrap();
        assert_eq!(
            with,
            [
                "fetch",
                "--progress",
                "--prune",
                "--",
                "origin",
                spec,
                hostile
            ]
        );
    }

    /// `cargo test -p ratatosk-app --lib print_auto_bootstrap -- --ignored --nocapture`
    /// prints the auto bootstrap, for running it by hand in a shell.
    #[test]
    #[ignore]
    fn print_auto_bootstrap() {
        let agent = crate::session::bootstrap_command("9.9.9", &[]);
        println!("{}", auto_bootstrap_command(&agent).unwrap());
        if let Some(dir) = std::env::var_os("RATATOSK_DUMP") {
            let dir = std::path::PathBuf::from(dir);
            std::fs::write(dir.join("payload.bin"), loop_payload()).unwrap();
        }
    }

    #[test]
    fn auto_bootstrap_applies_every_fallback() {
        let agent = crate::session::bootstrap_command("1.2.3", &[]);
        let auto = auto_bootstrap_command(&agent).expect("bootstrap shape changed");
        let inner = &auto[7..auto.len() - 1];
        assert!(
            auto.len() < 4000,
            "the command line stays short: {}",
            auto.len()
        );
        assert!(!inner.contains('\''));
        assert!(!inner.contains('\n'));
        for reason in ["noarch", "mkdir", "write", "nosum", "install"] {
            assert!(inner.contains(&format!("S_fall {reason}")), "{reason}");
        }
        assert!(inner.contains("S_fall noexec"));
        assert!(!inner.contains("exit 90") && !inner.contains("exit 92"));
        assert!(inner.contains("exit 91"), "a corrupt upload stays an error");
        assert!(auto_bootstrap_command("echo hi").is_none());
    }

    /// Runs the whole loop in a local `sh` with a 1 s watchdog tick, loaded
    /// over stdin as in a session (the script is too long for a Windows
    /// command line). None when there is no `sh` on PATH.
    fn local_loop() -> Option<std::process::Child> {
        use std::io::Write;
        let mut child = std::process::Command::new("sh")
            .arg("-c")
            .arg(LOAD)
            .env("RATATOSK_SH_IDLE_TICK", "1")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .ok()?;
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(&loop_payload())
            .ok()?;
        Some(child)
    }

    fn ping_request() -> &'static [u8] {
        b"Q ping 0 0\n"
    }

    #[test]
    fn loop_quits_after_a_silent_client() {
        use std::io::{BufRead, Write};
        use std::time::{Duration, Instant};
        let Some(mut child) = local_loop() else {
            return;
        };
        let mut stdin = child.stdin.take().unwrap();
        let mut out = std::io::BufReader::new(child.stdout.take().unwrap());
        let mut first = String::new();
        out.read_line(&mut first).unwrap();
        if !first.starts_with("RATATOSK_SH 1") {
            eprintln!("loop said {first:?}");
            return; // no git here
        }
        // pings every half second keep it going past four ticks
        let reader = std::thread::spawn(move || {
            let mut n = 0;
            let mut line = String::new();
            while out.read_line(&mut line).unwrap_or(0) > 0 {
                if line.starts_with("R 0 ") {
                    n += 1;
                }
                line.clear();
            }
            n
        });
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(6) {
            stdin.write_all(ping_request()).unwrap();
            stdin.flush().unwrap();
            std::thread::sleep(Duration::from_millis(500));
        }
        assert!(
            child.try_wait().unwrap().is_none(),
            "quit with a live client"
        );
        // then silence, stdin still open
        let silent = Instant::now();
        let status = loop {
            if let Some(st) = child.try_wait().unwrap() {
                break st;
            }
            assert!(
                silent.elapsed() < Duration::from_secs(20),
                "loop did not quit after a silent client"
            );
            std::thread::sleep(Duration::from_millis(100));
        };
        assert!(silent.elapsed() >= Duration::from_secs(2), "quit too early");
        let _ = status;
        drop(stdin);
        assert!(reader.join().unwrap() >= 10, "pings were answered");
    }
}
