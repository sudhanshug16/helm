import { expect, test } from "bun:test";
import { extractShellCommand, isSafeReadOnlyShellCommand } from "../policy/read-only-shell";

test.each([
  "ls -la",
  "pwd && ls -la ~/workspace 2>/dev/null || ls -la ~",
  "git status",
  "git log -n 10 --oneline",
  "rg foo src | head -n 20",
  "gh pr view 5022 --json title,state",
  "find src -name '*.ts'",
  "cat README.md | wc -l",
  "ls; pwd\ncat README.md 2>&1",
  "sed -n '1,50p' file",
  "git branch --all",
  "git branch --list main",
  "git tag -l",
  "git tag --list 'v*'",
  "git remote get-url origin",
  "git config --get user.name",
  "git reflog show HEAD",
  "gh api --method=GET repos/a/b",
])("allows read-only command %s", (command) => {
  expect(isSafeReadOnlyShellCommand(command)).toBe(true);
});

test.each([
  "rm -rf /", "ls && rm -rf build", "cat foo > bar.txt", "ls $(whoami)", "ls `id`",
  "find . -delete", "find . -exec rm {} +", "sed -i 's/a/b/' f", "git push",
  "git -c core.pager=sh status", "git branch -D feat", "gh pr merge 1", "gh api -X DELETE repos/a/b",
  "cat .env", "cat ~/.helm/credentials.json", "cat ~/.ssh/id_rsa", "env", "python3 -c 'print(1)'",
  "curl https://example.com", "cat 'missing", "", "# no commands", "ls |", "ls &&", "ls & pwd",
  "ls <(pwd)", "ls >(pwd)", "(ls)", "f() { ls; }", "source x", ". x", "eval ls", "exec ls",
  "$cmd file", "${cmd} file", "PATH=/tmp ls", "LD_PRELOAD=lib.so ls", "BASH_ENV=hook ls",
  "cat file 2>>/dev/null", "cat file 1>&2", "cat file &>/dev/null", "cat file 2>/tmp/log",
  "cat < .env", "cat .e\\nv", "cat ./'.en'v.local", "cat \"$HOME/.ssh/id_rsa\"", "cat .*",
  "git reflog expire HEAD", "git tag release", "git remote set-url origin x", "git config user.name test",
  "git log --output=out", "git grep -Osh needle", "gh api -XPOST repos/a/b", "gh api repos/a/b -f key=value",
  "gh api --raw-field=key=value repos/a/b", "gh api --input body.json repos/a/b", "rg --pre sh foo .",
  "sort -uoout file", "sort --compress-prog=sh file", "fd -x touch", "tree -o out", "date -s yesterday",
  "cat /etc/./shadow", "grep -f.env pattern", "gh auth status --show-token",
  "printf -v PATH %s /tmp", "jq 'env' file", "rg --hostname-bin=sh foo",
  "hostname new-name", "sed -n '1e touch out' file", "sed -n '1w out' file",
])("rejects unsafe or unknown command %s", (command) => {
  expect(isSafeReadOnlyShellCommand(command)).toBe(false);
});

test("extracts only shell calls and preserves direct CLI argument boundaries", () => {
  expect(extractShellCommand("acp.execute", "display", { input: { cmd: "ls" } })).toBe("ls");
  expect(extractShellCommand("acp.execute", "ls", { command: ["ls"], title: "ls" })).toBeUndefined();
  expect(extractShellCommand("acp.execute", "ls", { input: { truncated: "preview" } })).toBeUndefined();
  expect(extractShellCommand("acp.execute", "ls", {})).toBe("ls");
  expect(extractShellCommand("acp.read", "ls", { command: "ls" })).toBeUndefined();
  const command = extractShellCommand("shell.rg", "display", { cli: "rg", args: ["it's; literal", "src"] });
  expect(command).toBe("'rg' 'it'\\''s; literal' 'src'");
  expect(isSafeReadOnlyShellCommand(command!)).toBe(true);
});
