import { setGlobalOptions } from 'firebase-functions/v2';

/**
 * The most copies of any one function that can run at once, unless it sets
 * its own (28 December 2026): a ceiling on the bill if something floods the
 * site. Each copy takes many calls at a time, so this is far above a whole
 * year group using the form together. Imported first by index.ts, because it
 * applies only to functions defined after it.
 */
setGlobalOptions({ maxInstances: 40 });
