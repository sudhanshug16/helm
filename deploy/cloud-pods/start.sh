#!/bin/sh
# Starts a Cloud Pod, as its user. What matters here is called by its path: an agent could have installed another one at home.
mkdir -p "$HOME/.local/bin"
/usr/bin/sudo /usr/local/bin/helm-packages start

# Git commits nothing before it knows who the author is. A project's own setting wins, and so does one made here later.
if [ -n "$HELM_OWNER_EMAIL" ] && ! git config --global user.email >/dev/null; then
  git config --global user.name "$HELM_OWNER_NAME"
  git config --global user.email "$HELM_OWNER_EMAIL"
fi

# nproc, and with it make -j$(nproc), would count the processors of the whole machine.
read -r quota period </sys/fs/cgroup/cpu.max
if [ "$quota" != max ]; then export OMP_NUM_THREADS=$(((quota + period - 1) / period)); fi

# Podman gives what root may do in a pod to its first process too. Helm's has none of it, and nor has what it starts, but with sudo.
exec /usr/bin/setpriv --inh-caps=-all --ambient-caps=-all /usr/local/bin/helmd
