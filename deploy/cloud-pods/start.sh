#!/bin/sh
# Starts a Cloud Pod, as its user.
mkdir -p "$HOME/.local/bin"

# Git commits nothing before it knows who the author is. A project's own setting wins, and so does one made here later.
if [ -n "$HELM_OWNER_EMAIL" ] && ! git config --global user.email >/dev/null; then
  git config --global user.name "$HELM_OWNER_NAME"
  git config --global user.email "$HELM_OWNER_EMAIL"
fi

# nproc, and with it make -j$(nproc), would count the processors of the whole machine.
read -r quota period </sys/fs/cgroup/cpu.max
if [ "$quota" != max ]; then export OMP_NUM_THREADS=$(((quota + period - 1) / period)); fi

# By its path: an agent could have installed another one.
exec /usr/local/bin/helmd
