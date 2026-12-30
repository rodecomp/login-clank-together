#!/bin/sh
# Every commit of logindecomp carries the project identity. Installed as
#   pre-receive.d/identity  in the Forgejo repository (nothing else gets in, also not from GitHub)
#   pre-push                in the coordinator's repo and the sync's (nothing else goes out)
# GitHub runs no hooks of ours: what reaches it goes through the sync's pre-push.
allowed='ragnarok-clanker <ragnarok-clanker(@rodecomp\.online)?>'
status=0
while read -r a b c d; do
  # pre-push gets the remote's name and URL as arguments and "<local ref> <local sha> <remote ref> <remote sha>";
  # pre-receive gets no arguments and "<old sha> <new sha> <ref>".
  new=$b
  case "$new" in *[!0]*) ;; *) continue ;; esac
  log=$(git log --format='%an <%ae>%n%cn <%ce>' "$new") || exit 1
  bad=$(printf '%s\n' "$log" | sort -u | grep -vxE "$allowed")
  if [ -n "$bad" ]; then
    echo "refused: commits must be authored and committed as ragnarok-clanker, found:" >&2
    printf '%s\n' "$bad" >&2
    status=1
  fi
done
exit $status
