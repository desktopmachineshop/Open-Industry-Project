/** The first moment the demo is back to cardboard: January 2, 2027, by the visitor's own clock. */
const PRESENTS_END = new Date(2027, 0, 2)

/** Whether boxes are drawn as Christmas presents: only in the demo, and only until the holidays are over.
 * Read when the demo opens, so a tab left open past the end keeps its presents until it reloads. */
export const demoPresents = (demoSession: boolean, now = new Date()) => demoSession && now < PRESENTS_END
