/** The dashboard's People tab: invite someone, and see who joined, who is active and what each spends. */
export const PEOPLE_DASHBOARD_SCRIPT = `
var HelmPeople = (function () {
  function html(people, invite, h) {
    var esc = h.esc;
    var made = invite ? '<div class="reveal"><h4>Send this link to ' + esc(invite.name || invite.email) + "</h4>" + h.copyLine("Invite link", invite.inviteUrl) +
      '<div class="muted">It works once, until ' + esc(new Date(invite.expiresAt).toLocaleString()) + ".</div></div>" : "";
    var form = h.card("Invite someone", null, '<div class="body">' + made + '<form id="invite-person" class="form-row">' +
      '<input class="field" name="name" maxlength="120" placeholder="Name" aria-label="Name" required>' +
      '<input class="field" name="email" type="email" placeholder="Work email" aria-label="Work email" required>' +
      '<select class="field" name="role" aria-label="Role" style="flex:0 0 120px"><option value="member">Member</option><option value="admin">Admin</option></select>' +
      '<button class="btn primary" type="submit">Make invite link</button></form></div>');
    var joined = people.filter(function (p) { return p.joinedAt; }).length;
    var active = people.filter(function (p) { return p.lastAgentUseAt; }).length;
    var spend = people.reduce(function (sum, p) { return sum + p.spend30dUsd; }, 0);
    var time = function (iso, none) { return iso ? '<span title="' + esc(new Date(iso).toLocaleString()) + '">' + h.ago(iso) + "</span>" : '<span class="muted">' + none + "</span>"; };
    var rows = people.slice().sort(function (a, b) { return b.spend30dUsd - a.spend30dUsd || a.name.localeCompare(b.name); }).map(function (p) {
      return "<tr><td><strong>" + esc(p.name) + "</strong>" + (p.role === "admin" ? ' <span class="badge accent">admin</span>' : "") + (p.disabled ? ' <span class="badge danger">disabled</span>' : "") +
        '<div class="muted">' + esc(p.email) + "</div></td><td>" + time(p.joinedAt, "Not yet") + "</td><td>" + time(p.lastSeenAt, "Never") + "</td><td>" + time(p.lastAgentUseAt, "Not in 30 days") +
        "</td><td>" + (p.cloudPod ? esc(p.cloudPod) : '<span class="muted">None</span>') + '</td><td class="num">' + h.num(p.requests30d) + '</td><td class="num">' + h.usd(p.spend7dUsd) + '</td><td class="num">' + h.usd(p.spend30dUsd) + "</td></tr>";
    });
    return '<div class="grid kpis">' + h.kpi("Joined", h.num(joined), "of " + h.num(people.length) + (people.length === 1 ? " person" : " people")) +
      h.kpi("Used AI", h.num(active), "in 30 days") + h.kpi("Spend", h.usd(spend), "in 30 days, estimated") + "</div>" + form + '<div style="height:14px"></div>' +
      h.card("People", people.length, h.table([{ label: "Person" }, { label: "Joined" }, { label: "Last online" }, { label: "Last used AI" }, { label: "Container" }, { label: "Requests, 30 days", num: true }, { label: "Spend, 7 days", num: true }, { label: "Spend, 30 days", num: true }], rows, "Nobody yet. Invite the first person above.")) +
      '<p class="muted">The Hub shows you when and how much, never what someone wrote.</p>';
  }
  return { html: html };
})();
`;
