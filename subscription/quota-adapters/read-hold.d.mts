/** `billing`: the plan or its extra charges have to be checked. `terms`: the account page names the very reason. `usage-key`: the
 * separate key that reads the usage. `refused`: the provider said no, and not why. */
export type ReadHold = 'billing' | 'terms' | 'usage-key' | 'refused'
export declare function readHold(reason: string | undefined, quota: string | undefined): ReadHold | undefined
