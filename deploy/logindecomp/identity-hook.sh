#!/bin/sh
# Every commit of logindecomp and its engine carries the project identity and no private name. Installed as
#   pre-receive.d/identity  in both Forgejo repositories (nothing else gets in, also not from GitHub)
#   pre-push                in the coordinator's repo, the sync's and maintainers' clones (nothing else goes out)
# GitHub runs no hooks of ours: what reaches it goes through a pre-push.
# Per repository, in its git config and never in a tracked file:
#   clank.forbidden  extended regex of words no commit may add (message, file, path, ref, tag); required
#   clank.baseline   commit whose history predates this rule (optional)
allowed='ragnarok-clanker <ragnarok-clanker(@rodecomp\.online)?>'
words=$(git config clank.forbidden)
[ -n "$words" ] || { echo 'refused: clank.forbidden is not configured in this repository' >&2; exit 1; }
baseline=$(git config clank.baseline)
pushing=$#
status=0
refuse() { echo "refused: $1" >&2; status=1; }
hits() { LC_ALL=C grep -aiE -- "$words"; }
while read -r a b c d; do
  # pre-push gets the remote's name and URL as arguments and "<local ref> <local sha> <remote ref> <remote sha>";
  # pre-receive gets no arguments and "<old sha> <new sha> <ref>".
  new=$b
  if [ "$pushing" -gt 0 ]; then old=$d; else old=$a; fi
  case "$new" in *[!0]*) ;; *) continue ;; esac
  [ -z "$(printf '%s\n' "$c" | hits)" ] || refuse 'the ref name contains a forbidden word'
  if [ "$(git cat-file -t "$new")" = tag ]; then
    tag=$(git cat-file tag "$new") || exit 1
    [ -z "$(printf '%s\n' "$tag" | hits)" ] || refuse 'the tag contains a forbidden word'
    tagger=$(printf '%s\n' "$tag" | sed -n '/^$/q; s/^tagger \(.*>\).*/\1/p')
    printf '%s\n' "$tagger" | grep -qxE "$allowed" || refuse "tags must be made as ragnarok-clanker, found: $tagger"
  fi
  set -- "$new"
  for known in "$old" "$baseline"; do
    case "$known" in *[!0]*) git cat-file -e "$known^{commit}" 2>/dev/null && set -- "$@" "^$known" ;; esac
  done
  commits=$(git rev-list "$@" --) || exit 1
  for commit in $commits; do
    who=$(git log -1 --no-mailmap --format='%an <%ae>%n%cn <%ce>' "$commit" --) || exit 1
    bad=$(printf '%s\n' "$who" | sort -u | grep -vxE "$allowed")
    [ -z "$bad" ] || refuse "$commit must be authored and committed as ragnarok-clanker, found: $bad"
    [ -z "$(git log -1 --format=%B "$commit" -- | hits)" ] || refuse "the message of $commit contains a forbidden word"
    # Added lines and paths only, so a commit that removes a word passes. NULs go first: busybox grep
    # stops at one, and without them UTF-16 text matches too.
    [ -z "$(git -c core.quotePath=false show --format= --text --no-textconv --no-ext-diff --no-renames --no-color -c -U0 "$commit" -- | LC_ALL=C tr -d '\000' | LC_ALL=C grep -aE '^ *\+' | hits)" ] || refuse "$commit adds a forbidden word"
  done
done
exit $status
