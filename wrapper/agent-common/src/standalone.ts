/** Whether this process belongs to the standalone trial (ADR-0064 D6).
 *  Only the trial's start stage sets the variable, after the user has
 *  accepted its terms. It is not a runner or wrapper setting. */
export function isStandaloneTrial(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.KAOIRO_STANDALONE === "true";
}
