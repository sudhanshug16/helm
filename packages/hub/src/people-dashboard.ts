/** The activity part of the dashboard's People tab: who joined, who is active and what each spends. */
export const PEOPLE_DASHBOARD_SCRIPT = `
var HelmPeople = (function () {
  function kpis(people, h) {
    var joined = people.filter(function (p) { return p.joinedAt; }).length;
    var active = people.filter(function (p) { return p.lastAgentUseAt; }).length;
    var spend = people.reduce(function (sum, p) { return sum + p.spend30dUsd; }, 0);
    return '<div class="grid kpis">' + h.kpi("Joined", h.num(joined), "of " + h.num(people.length) + (people.length === 1 ? " person" : " people")) +
      h.kpi("Used AI", h.num(active), "in 30 days") + h.kpi("Spend", h.usd(spend), "in 30 days, estimated") + "</div>";
  }
  function activity(p, h) {
    var time = function (label, iso, none) { return "<div>" + label + " " + (iso ? '<span title="' + h.esc(new Date(iso).toLocaleString()) + '">' + h.ago(iso) + "</span>" : none) + "</div>"; };
    return '<div class="muted" style="white-space:nowrap">' + (p.joinedAt ? time("Joined", p.joinedAt) : "<div>Has not joined yet</div>") + time("Online", p.lastSeenAt, "never") +
      time("Used AI", p.lastAgentUseAt, "not in 30 days") + (p.cloudPod ? "<div>Container " + h.esc(p.cloudPod) + "</div>" : "") + "</div>";
  }
  return { kpis: kpis, activity: activity };
})();
`;
