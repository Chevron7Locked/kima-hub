#!/bin/bash
# Gives a git worktree's backend its own generated Prisma client, for a ticket that changes `prisma/schema.prisma`.
# A worktree's `node_modules` is usually a link to the main checkout's, and `prisma generate` through that link
# rewrites the client the main checkout runs on. Here `node_modules` becomes a real folder of links to the shared
# packages, except `.prisma`, `prisma` and `@prisma/client`, which are copied; the client is then generated there.
# The folder is built beside the link (`node_modules.new`) and swapped in; the link waits as `node_modules.prev`.
# Cut off while building, the worktree is as it was. A signal or failure after the swap puts the link back. Killed
# outright, the next run goes on from where it stopped and never puts the link back, as a generate may still be writing.
# Refuses in the main checkout, and before generating if the client would land outside this worktree.
# Run again after each schema change.
set -eu

node24=$(ls -d "$HOME"/.nvm/versions/node/v24.* 2>/dev/null | sort -V | tail -1)
[ -n "$node24" ] && PATH="$node24/bin:$PATH"

backend=$(cd "$(dirname "$0")/.." && pwd -P)
modules="$backend/node_modules"
staging="$backend/node_modules.new"
previous="$backend/node_modules.prev"
cd "$backend"

gitdir=$(git rev-parse --absolute-git-dir)
common=$(cd "$(git rev-parse --git-common-dir)" && pwd -P)
if [ "$gitdir" = "$common" ]; then
    echo "own-prisma-client: this is the main checkout. Run 'npx prisma generate' here instead." >&2
    exit 1
fi

# A run killed outright leaves one of three things. Still the link: the folder was half built, so drop it. Nothing
# there: it died between the two moves of the swap, so finish the swap. A folder with the link beside it: died after
# the swap, so go on to generate.
if [ -L "$modules" ]; then
    rm -rf "$staging"
    rm -f "$previous"
elif [ ! -e "$modules" ]; then
    if [ -d "$staging" ]; then mv "$staging" "$modules"; elif [ -L "$previous" ]; then mv "$previous" "$modules"; fi
fi

# A signal or failure puts the link back, only for the run that made the swap: a resumed run may have an earlier
# generate still writing, so it leaves the folder.
resumed=""
[ -L "$previous" ] && [ ! -L "$modules" ] && resumed=1
undo() {
    rm -rf "$staging"
    [ -z "$resumed" ] && [ -L "$previous" ] && [ ! -L "$modules" ] || return 0
    rm -rf "$modules"
    mv "$previous" "$modules"
}
finished=""
trap '[ -n "$finished" ] || undo' EXIT
trap 'exit 1' INT TERM HUP

# Whether a path in node_modules is a copy kept inside this worktree, not a link to another checkout's.
own() { [ -e "$1" ] && [ ! -L "$1" ] && [ "$(cd "$1" && pwd -P)" = "$modules${1#"$modules"}" ]; }

if [ -L "$modules" ]; then
    shared=$(cd "$modules" && pwd -P)
    mkdir "$staging"
    for entry in "$shared"/* "$shared"/.[!.]*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        name=$(basename "$entry")
        case "$name" in
            .prisma | prisma | .bin) cp -PR "$entry" "$staging/$name" ;;
            @prisma)
                mkdir "$staging/@prisma"
                for inner in "$entry"/*; do
                    if [ "$(basename "$inner")" = client ]; then cp -PR "$inner" "$staging/@prisma/client"
                    else ln -s "$inner" "$staging/@prisma/$(basename "$inner")"; fi
                done ;;
            *) ln -s "$entry" "$staging/$name" ;;
        esac
    done
    mv "$modules" "$previous"
    mv "$staging" "$modules"
fi

for path in .prisma/client prisma @prisma/client; do
    if ! own "$modules/$path"; then
        echo "own-prisma-client: $modules/$path is not a copy inside this worktree; not generating." >&2
        exit 1
    fi
done

./node_modules/.bin/prisma generate
node scripts/check-prisma-client.mjs
finished=1
rm -f "$previous"
echo "own-prisma-client: $modules/.prisma/client now matches prisma/schema.prisma"
