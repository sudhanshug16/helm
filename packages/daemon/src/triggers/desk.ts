/** What the clock and the events may ask about computers. */
export interface Desk {
  /** Also when it does not answer. */
  hubSetUp(): boolean;
  /**
   * Who may start a turn now. "hub": the Hub answered just now and the newest ops are here. "home": no Hub is set up, so
   * only a trigger's home computer does it. "wait": one is set up and does not answer. Syncs first.
   */
  decides(): Promise<"hub" | "home" | "wait">;
  /** This computer does what only one should do (polling, the Slack socket). `hub`: among those the Hub hears. */
  leads(among?: "hub"): boolean;
  /** Exchange ops with the Hub. True when everything written here is there. */
  sync(): Promise<boolean>;
}
