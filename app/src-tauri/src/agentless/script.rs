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
    "reflog",
    "lost",
    "blame",
    "blob",
    "wtblob",
    "tmpl",
    "ignore",
    "init",
    "bisectst",
    "bisectn",
    "bisectc",
    "bisectanc",
    "bisect",
    "sqabort",
    "fpatch",
    "fpatchr",
    "fpcount",
    "fpname",
    "am",
    "wapply",
];

/// Opcodes that stream progress and can be cancelled.
pub const STREAM_OPS: &[&str] = &[
    "commit", "merge", "mergenf", "mergeff", "mergesq", "pick", "rebase", "oper", "fetch", "pull",
    "push", "pushref", "pushdel",
    "clone", // not a mutation: a stream op so that it can be cancelled
    "pickaxe",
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
    r#"S_opst() { S_gd=$(g rev-parse --absolute-git-dir) || return 1; for S_f in rebase-merge rebase-apply/rebasing rebase-apply/applying rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG SQUASH_MSG; do [ -e "$S_gd/$S_f" ] && printf "%s\n" "$S_f"; done; return 0; }"#,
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
    r#"S_o_mergenf() { S_cd "$1"; S_bg merge --progress --no-edit --no-ff "$2"; }"#,
    r#"S_o_mergeff() { S_cd "$1"; S_bg merge --progress --no-edit --ff-only "$2"; }"#,
    r#"S_o_mergesq() { S_cd "$1"; S_bg merge --progress --no-edit --ff --squash "$2"; }"#,
    // take a squash back (it is no operation to git)
    r#"S_o_sqabort() { S_cd "$1"; g reset --merge -q; }"#,
    // patches: out as format-patch, in from stdin (the payload)
    r#"S_o_fpatch() { S_cd "$1"; shift; for S_s in "$@"; do g format-patch --stdout --binary --no-ext-diff --no-textconv --no-cover-letter --src-prefix=a/ --dst-prefix=b/ -1 "$S_s" -- >"$S_T/p" || return 1; S_id=$(g rev-parse -q --verify "$S_s^{commit}") || return 1; case $(head -n 1 "$S_T/p") in "From $S_id "*) grep -q "^diff --git " "$S_T/p";; *) false;; esac || { printf "%s is a merge or empty commit: it has no patch\n" "$S_s" >&2; return 3; }; cat "$S_T/p"; done; }"#,
    r#"S_o_fpatchr() { S_cd "$1"; g format-patch --stdout --binary --no-ext-diff --no-textconv --no-cover-letter --src-prefix=a/ --dst-prefix=b/ "$2" --; }"#,
    r#"S_o_fpcount() { S_cd "$1"; g rev-list --count --no-merges "$2" --; }"#,
    r#"S_o_fpname() { S_cd "$1"; g log -1 "--format=%h%x00%f" "$2" --; }"#,
    r#"S_o_am() { S_cd "$1"; g diff --cached --quiet || { printf "there are staged changes; commit or stash them first\n" >&2; return 3; }; g am --3way; }"#,
    r#"S_o_wapply() { S_cd "$1"; g apply --whitespace=nowarn -; }"#,
    r#"S_o_pick() { S_cd "$1"; S_s=$2; S_v=$3; S_c=$(g rev-list --parents -n1 "$S_s" -- | wc -w); if [ "$S_v" = 1 ]; then set -- revert --no-edit; else set -- cherry-pick; fi; [ "${S_c##* }" -gt 2 ] && set -- "$@" -m 1; S_bg "$@" "$S_s"; }"#,
    r#"S_o_reset() { S_cd "$1"; case $3 in s) S_m=--soft;; m) S_m=--mixed;; h) S_m=--hard;; *) return 2;; esac; g reset -q $S_m "$2" --; S_r=$?; [ "$S_r" = 1 ] && [ "$3" = m ] && return 0; return "$S_r"; }"#,
    r#"S_o_rebase() { S_cd "$1"; S_bg -c core.editor=true rebase "$2"; }"#,
    r#"S_o_oper() { S_cd "$1"; case $2:$3 in merge:abort) S_bg merge --abort;; merge:continue) S_bg -c core.editor=true commit --no-edit --cleanup=strip;; rebase:abort|rebase:continue|rebase:skip|cherry-pick:abort|cherry-pick:continue|cherry-pick:skip|revert:abort|revert:continue|revert:skip|am:abort|am:continue|am:skip) S_bg -c core.editor=true "$2" "--$3";; bisect:abort) S_bg bisect reset;; *) return 2;; esac; }"#,
    r#"S_o_bisectst() { S_cd "$1"; S_gd=$(g rev-parse --absolute-git-dir) || return 1; S_pt cat "$S_gd/BISECT_START"; S_pt cat "$S_gd/BISECT_TERMS"; S_pt tail -c 1048576 "$S_gd/BISECT_LOG"; S_pt g for-each-ref "--format=%(objectname) %(refname)" refs/bisect; S_pt g rev-parse -q --verify HEAD; }"#,
    r#"S_o_bisectn() { S_cd "$1"; S_b=$2; shift 2; g rev-list --bisect-vars "$S_b" --not "$@" --; }"#,
    r#"S_o_bisectc() { S_cd "$1"; S_b=$2; shift 2; g rev-list "$S_b" --not "$@" --; }"#,
    r#"S_o_bisectanc() { S_cd "$1"; g merge-base --is-ancestor "$2" "$3"; }"#,
    r#"S_o_bisect() { S_cd "$1"; case $2 in start) shift 2; g bisect start "$@" --;; mark) case $3 in good|bad|skip|old|new) g bisect "$3" "$4";; *) return 2;; esac;; reset) g bisect reset;; next) g bisect next;; *) return 2;; esac; }"#,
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
    r#"S_o_pickaxe() { S_cd "$1"; export GIT_FLUSH=1; S_all=; [ "$7" = 1 ] && S_all="--branches --remotes --tags"; case $2 in s) S_pk="-S$4";; g) S_pk="-G$4";; *) return 2;; esac; S_ic=; [ "$3" = 1 ] && S_ic=--regexp-ignore-case; S_bg -c log.follow=false log --stdin -z --no-textconv --no-ext-diff --no-show-signature "--format=%H%x00%an%x00%at%x00%s" "-n$5" $S_all $S_ic "$S_pk" -- ${6:+"$6"}; }"#,
    r#"S_o_hist() { S_cd "$1"; g log --follow -z --name-only --no-color "--format=%x1e%H%x1f%an%x1f%at%x1f%s" "-n$2" -- "$3"; }"#,
    r#"S_o_reflog() { S_cd "$1"; g reflog exists "$2" || return 0; g rev-parse -q --verify "$2^{commit}" >/dev/null || return 0; g log -g -z --no-show-signature --date=unix "--format=%H%x1f%gd%x1f%gs" "-n$3" "$2" --; }"#,
    r#"S_o_lost() { S_cd "$1"; g rev-list --ignore-missing --stdin --not HEAD --branches --remotes --tags -- | head -c "$2"; }"#,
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

    /// The reflog ops with real git in a real `sh`: a commit lost to `reset --hard` comes back
    /// marked unreachable. Skipped when no `sh` is on PATH (plain Windows).
    #[test]
    fn reflog_ops_find_a_commit_lost_to_reset() {
        use ratatosk_protocol::{mark_lost, parse_reflog};
        use std::process::{Command, Stdio};

        let dir = std::env::temp_dir().join(format!("ratatosk-reflog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| {
            let ok = Command::new("git")
                .current_dir(&dir)
                .args(["-c", "user.name=Ann", "-c", "user.email=ann@example.com"])
                .args([
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "core.logAllRefUpdates=true",
                ])
                .args(args)
                .output()
                .unwrap()
                .status
                .success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q"]);
        git(&["config", "core.logAllRefUpdates", "true"]);
        git(&["commit", "-q", "--allow-empty", "-m", "one"]);
        git(&["commit", "-q", "--allow-empty", "-m", "two $(false) `x`"]);
        git(&["reset", "-q", "--hard", "HEAD~1"]);

        let defs: Vec<&str> = OP_FUNCS
            .iter()
            .filter(|f| f.starts_with("S_o_reflog() {") || f.starts_with("S_o_lost() {"))
            .copied()
            .collect();
        let script = format!(
            "g() {{ git \"$@\"; }}; S_cd() {{ cd -- \"$1\"; }}; {}; S_o_$0 . \"$@\"",
            defs.join("; ")
        );
        let run = |op: &str, args: &[&str], input: &[u8]| -> Option<Vec<u8>> {
            let mut child = Command::new("sh")
                .current_dir(&dir)
                .args(["-c", &script, op])
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .ok()?;
            std::io::Write::write_all(&mut child.stdin.take().unwrap(), input).unwrap();
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success(), "{op}");
            Some(out.stdout)
        };
        if let Some(out) = run("reflog", &["HEAD", "10"], b"") {
            let mut entries = parse_reflog(&out, "HEAD");
            assert_eq!(entries.len(), 3);
            assert_eq!(entries[1].message, "two $(false) `x`");
            let shas: String = entries.iter().map(|e| format!("{}\n", e.sha)).collect();
            mark_lost(
                &mut entries,
                &run("lost", &["100000"], shas.as_bytes()).unwrap(),
            );
            let reachable: Vec<bool> = entries.iter().map(|e| e.reachable).collect();
            assert_eq!(reachable, [true, false, true]);
            // a ref without a reflog answers nothing
            assert_eq!(run("reflog", &["refs/heads/nope", "10"], b"").unwrap(), b"");
        }
        let _ = std::fs::remove_dir_all(&dir);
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

    /// SearchCode's text reaches git as one word glued to `-S` / `-G`,
    /// whatever it holds.
    #[test]
    fn pickaxe_passes_the_text_as_one_word() {
        let f = OP_FUNCS
            .iter()
            .find(|f| f.starts_with("S_o_pickaxe() {"))
            .unwrap();
        let script = format!(
            "S_cd() {{ :; }}; S_bg() {{ printf '%s\\n' \"$@\"; }}; {f}; S_o_pickaxe \"$@\""
        );
        let argv = |args: &[&str]| {
            let out = std::process::Command::new("sh")
                .args(["-c", &script, "sh"])
                .args(args)
                .output()
                .ok()?;
            assert!(out.status.success());
            let text = String::from_utf8(out.stdout).unwrap();
            Some(text.lines().map(String::from).collect::<Vec<_>>())
        };
        let hostile = "--all $(touch x) `y` * ; & | 'q' \"w\"";
        let Some(got) = argv(&["/r", "s", "0", hostile, "101", ""]) else {
            return;
        };
        let glued = format!("-S{hostile}");
        assert_eq!(&got[got.len() - 3..], ["-n101", glued.as_str(), "--"]);
        let got = argv(&["/r", "g", "1", "a b", "3", ":(literal)my dir/a b"]).unwrap();
        assert_eq!(
            &got[got.len() - 5..],
            [
                "-n3",
                "--regexp-ignore-case",
                "-Ga b",
                "--",
                ":(literal)my dir/a b"
            ]
        );
    }

    /// SearchCode from the engine through a live loop to real git.
    #[test]
    fn code_search_through_a_local_loop() {
        use crate::agentless::engine;
        use ratatosk_protocol::{
            read_frame, write_frame, ClientMsg, Request, Response, RpcResult, ServerMsg,
        };
        use std::io::{BufRead, BufReader};

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().replace('\\', "/");
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(dir.path())
                .args(["-c", "user.name=T", "-c", "user.email=t@example.invalid"])
                .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
        };
        git(&["init", "-q"]);
        for (text, subject) in [
            ("x\n", "start"),
            ("x\nNeedle $(id) 'q'\n", "add"),
            ("x\n", "drop"),
        ] {
            std::fs::write(dir.path().join("my file"), text).unwrap();
            git(&["add", "-A"]);
            git(&["commit", "-q", "-m", subject]);
        }
        // a branch the graph filter will hide
        git(&["checkout", "-q", "-b", "side"]);
        std::fs::write(dir.path().join("s"), "onside\n").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-q", "-m", "side"]);
        git(&["checkout", "-q", "-"]);
        // after the setup: the test loop ends itself after 4 idle seconds
        let Some(mut child) = local_loop() else {
            return;
        };
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let mut first = String::new();
        out.read_line(&mut first).unwrap();
        if !first.starts_with("RATATOSK_SH 1") {
            eprintln!("loop said {first:?}");
            return;
        }
        let (mut w, mut r) = engine::spawn(
            Box::new(child.stdin.take().unwrap()),
            Box::new(out),
            Default::default(),
            "pickaxe-test",
        );
        let mut id = 0;
        let mut call = |req: Request| {
            id += 1;
            write_frame(&mut w, &ClientMsg::Request { id, req }).unwrap();
            loop {
                match read_frame::<_, ServerMsg>(&mut r).unwrap().unwrap() {
                    ServerMsg::Response { id: got, result } if got == id => return result,
                    _ => {}
                }
            }
        };
        call(Request::OpenRepo { path: root });
        let mut search = |query: &str, regex, ignore_case, path: Option<&str>, limit| {
            // every other call asks for all refs: the same answer on a one-branch repo
            let all = limit == 50 && regex;
            let res = call(Request::SearchCode {
                query: query.into(),
                regex,
                ignore_case,
                path: path.map(Into::into),
                limit,
                all_refs: all,
            });
            match res {
                RpcResult::Ok {
                    value:
                        Response::SearchCodeHits {
                            hits,
                            truncated,
                            timed_out: false,
                            all_refs,
                        },
                } => {
                    assert_eq!(all_refs, all);
                    Ok((
                        hits.into_iter().map(|h| h.summary).collect::<Vec<_>>(),
                        truncated,
                    ))
                }
                RpcResult::Err { error } => Err(error.message),
                other => panic!("{other:?}"),
            }
        };
        let both = vec!["drop".to_string(), "add".to_string()];
        assert_eq!(
            search("Needle $(id) 'q'", false, false, None, 50),
            Ok((both.clone(), false))
        );
        assert_eq!(
            search("needle", false, false, None, 50),
            Ok((vec![], false))
        );
        assert_eq!(
            search("^need+le ", true, true, Some("my file"), 50),
            Ok((both, false))
        );
        assert_eq!(
            search("Needle", false, false, Some("other"), 50),
            Ok((vec![], false))
        );
        assert_eq!(
            search("Needle", false, false, None, 1),
            Ok((vec!["drop".to_string()], true))
        );
        assert!(search("(", true, false, None, 50)
            .unwrap_err()
            .contains("invalid regex"));
        // all refs: a commit on a branch the graph filter hides
        call(Request::SetGraphFilter {
            hidden: vec!["side".into()],
            solo: vec![],
        });
        for (all_refs, want) in [(false, 0), (true, 1)] {
            let res = call(Request::SearchCode {
                query: "onside".into(),
                regex: false,
                ignore_case: false,
                path: None,
                limit: 10,
                all_refs,
            });
            match res {
                RpcResult::Ok {
                    value: Response::SearchCodeHits { hits, .. },
                } => assert_eq!(hits.len(), want, "all_refs {all_refs}"),
                other => panic!("{other:?}"),
            }
        }
        // bisect: candidates come back, and next is accepted
        call(Request::BisectStart {
            bad: Some("HEAD".into()),
            good: vec!["HEAD~2".into()],
        });
        match call(Request::Status) {
            RpcResult::Ok {
                value: Response::Status { status },
            } => assert_eq!(status.bisect.unwrap().candidates.unwrap().len(), 2),
            other => panic!("{other:?}"),
        }
        assert!(matches!(call(Request::BisectNext), RpcResult::Ok { .. }));
        call(Request::BisectReset);
        drop(w);
        let _ = child.kill();
        let _ = child.wait();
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

    /// Guided bisect through the engine and a live loop: start, mark to the
    /// first bad commit, reset. Skipped where there is no `sh` or git.
    #[test]
    fn bisect_through_a_local_loop() {
        use crate::agentless::engine;
        use ratatosk_protocol::{
            read_frame, write_frame, BisectMarkKind, ClientMsg, Request, Response, RpcResult,
            ServerMsg, Status,
        };
        use std::io::{BufRead, BufReader};

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().replace('\\', "/");
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(dir.path())
                .args(["-c", "user.name=T", "-c", "user.email=t@example.invalid"])
                .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-q"]);
        let mut shas = Vec::new();
        for i in 1..=8 {
            std::fs::write(dir.path().join("f"), format!("v{i}\n")).unwrap();
            git(&["add", "f"]);
            git(&["commit", "-q", "-m", &format!("c{i}")]);
            shas.push(git(&["rev-parse", "HEAD"]));
        }
        // after the setup: the test loop ends itself after 4 idle seconds
        let Some(mut child) = local_loop() else {
            return;
        };
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let mut first = String::new();
        out.read_line(&mut first).unwrap();
        if !first.starts_with("RATATOSK_SH 1") {
            eprintln!("loop said {first:?}");
            return;
        }
        let (mut w, mut r) = engine::spawn(
            Box::new(child.stdin.take().unwrap()),
            Box::new(out),
            Default::default(),
            "bisect-test",
        );
        let mut id = 0;
        let mut call = |req: Request| {
            id += 1;
            write_frame(&mut w, &ClientMsg::Request { id, req }).unwrap();
            loop {
                match read_frame::<_, ServerMsg>(&mut r).unwrap().unwrap() {
                    ServerMsg::Response { id: got, result } if got == id => return result,
                    _ => {}
                }
            }
        };
        fn ok(r: RpcResult) -> Response {
            match r {
                RpcResult::Ok { value } => value,
                RpcResult::Err { error } => panic!("{error:?}"),
            }
        }
        fn status(r: RpcResult) -> Status {
            match ok(r) {
                Response::Status { status } => status,
                other => panic!("{other:?}"),
            }
        }
        ok(call(Request::OpenRepo { path: root.clone() }));
        ok(call(Request::BisectStart {
            bad: Some("HEAD".into()),
            good: vec![shas[0].clone()],
        }));
        let s = *status(call(Request::Status)).bisect.expect("bisecting");
        assert_eq!(s.bad.as_deref(), Some(shas[7].as_str()));
        assert!(s.steps.is_some() && s.remaining.is_some());
        // the bug arrives in c6
        for _ in 0..6 {
            let s = *status(call(Request::Status)).bisect.unwrap();
            if s.first_bad.is_some() {
                break;
            }
            let at = shas.iter().position(|x| Some(x) == s.current.as_ref());
            ok(call(Request::BisectMark {
                mark: if at.unwrap() >= 5 {
                    BisectMarkKind::Bad
                } else {
                    BisectMarkKind::Good
                },
                sha: None,
            }));
        }
        let s = *status(call(Request::Status)).bisect.unwrap();
        assert_eq!(s.first_bad.as_deref(), Some(shas[5].as_str()));
        ok(call(Request::BisectReset));
        assert!(status(call(Request::Status)).bisect.is_none());
        assert_eq!(git(&["rev-parse", "HEAD"]), shas[7]);
        drop(w);
        let _ = child.kill();
        let _ = child.wait();
    }

    /// Merge modes and patches through the engine and a live loop. Skipped where there is no
    /// `sh` or git.
    #[test]
    fn merge_modes_and_patches_through_a_local_loop() {
        use crate::agentless::engine;
        use ratatosk_protocol::{
            read_frame, write_frame, ClientMsg, ErrorCode, MergeMode, OperationAction, PatchMode,
            Request, Response, RpcResult, ServerMsg, Status,
        };
        use std::io::{BufRead, BufReader};

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().replace('\\', "/");
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(dir.path())
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        let write = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        let Some(mut child) = local_loop() else {
            return;
        };
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let mut first = String::new();
        out.read_line(&mut first).unwrap();
        if !first.starts_with("RATATOSK_SH 1") {
            eprintln!("loop said {first:?}");
            return;
        }
        git(&["init", "-q"]);
        for (k, v) in [
            ("user.name", "T"),
            ("user.email", "t@example.invalid"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
        ] {
            git(&["config", k, v]);
        }
        write("f", "one\n");
        git(&["add", "f"]);
        git(&["commit", "-q", "-m", "c1"]);
        git(&["branch", "-M", "main"]);
        git(&["checkout", "-q", "-b", "topic"]);
        write("t", "t\n");
        git(&["add", "t"]);
        git(&["commit", "-q", "-m", "topic work"]);
        let topic = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-q", "main"]);
        let base = git(&["rev-parse", "HEAD"]);

        let (mut w, mut r) = engine::spawn(
            Box::new(child.stdin.take().unwrap()),
            Box::new(out),
            Default::default(),
            "patch-test",
        );
        let mut id = 0;
        let mut call = |req: Request| {
            id += 1;
            write_frame(&mut w, &ClientMsg::Request { id, req }).unwrap();
            loop {
                match read_frame::<_, ServerMsg>(&mut r).unwrap().unwrap() {
                    ServerMsg::Response { id: got, result } if got == id => return result,
                    _ => {}
                }
            }
        };
        fn ok(r: RpcResult) -> Response {
            match r {
                RpcResult::Ok { value } => value,
                RpcResult::Err { error } => panic!("{error:?}"),
            }
        }
        fn code(r: RpcResult) -> ErrorCode {
            match r {
                RpcResult::Ok { value } => panic!("{value:?}"),
                RpcResult::Err { error } => error.code,
            }
        }
        fn status(r: RpcResult) -> Status {
            match ok(r) {
                Response::Status { status } => status,
                other => panic!("{other:?}"),
            }
        }
        fn merge(mode: MergeMode) -> Request {
            Request::Merge {
                branch: "topic".into(),
                mode,
            }
        }
        ok(call(Request::OpenRepo { path: root.clone() }));

        ok(call(merge(MergeMode::Squash)));
        let s = status(call(Request::Status));
        assert!(s.squash && s.operation.is_none() && s.staged.len() == 1);
        ok(call(Request::Operation {
            action: OperationAction::Abort,
        }));
        let s = status(call(Request::Status));
        assert!(!s.squash && s.staged.is_empty());
        ok(call(merge(MergeMode::NoFf)));
        assert_eq!(
            git(&["log", "-1", "--format=%P"]),
            format!("{base} {topic}")
        );

        // a merge commit has no patch; one commit does
        let head = git(&["rev-parse", "HEAD"]);
        let merged = call(Request::FormatPatch {
            shas: vec![head],
            base: None,
        });
        assert_eq!(code(merged), ErrorCode::BadRequest);
        let Response::Patch {
            name,
            data,
            commits,
        } = ok(call(Request::FormatPatch {
            shas: vec![topic.clone()],
            base: None,
        }))
        else {
            panic!("no patch");
        };
        assert_eq!((name.as_str(), commits), ("0001-topic-work.patch", 1));
        let Response::Patch { commits, .. } = ok(call(Request::FormatPatch {
            shas: vec!["topic".into()],
            base: Some(base.clone()),
        })) else {
            panic!("no patch");
        };
        assert_eq!(commits, 1);

        git(&["reset", "-q", "--hard", &base]);
        ok(call(merge(MergeMode::FfOnly)));
        assert_eq!(git(&["rev-parse", "HEAD"]), topic);
        git(&["reset", "-q", "--hard", &base]);
        ok(call(Request::ApplyPatch {
            data: data.clone(),
            mode: PatchMode::Am,
        }));
        assert_eq!(git(&["log", "-1", "--format=%s"]), "topic work");
        git(&["reset", "-q", "--hard", &base]);
        ok(call(Request::ApplyPatch {
            data: data.clone(),
            mode: PatchMode::Apply,
        }));
        assert!(dir.path().join("t").exists());
        let again = call(Request::ApplyPatch {
            data: data.clone(),
            mode: PatchMode::Apply,
        });
        assert_eq!(code(again), ErrorCode::GitFailed);
        std::fs::remove_file(dir.path().join("t")).unwrap();

        // a conflicting patch leaves "am" in progress
        write("t", "mine\n");
        git(&["add", "t"]);
        git(&["commit", "-q", "-m", "mine"]);
        let stopped = call(Request::ApplyPatch {
            data,
            mode: PatchMode::Am,
        });
        assert_eq!(code(stopped), ErrorCode::Conflict);
        assert_eq!(
            status(call(Request::Status)).operation.as_deref(),
            Some("am")
        );
        ok(call(Request::Operation {
            action: OperationAction::Abort,
        }));
        assert!(status(call(Request::Status)).operation.is_none());
        drop(w);
        let _ = child.kill();
        let _ = child.wait();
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
