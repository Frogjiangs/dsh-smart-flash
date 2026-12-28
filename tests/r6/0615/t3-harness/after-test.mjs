// Both runners execute cleanup for the individual test, including on assertion failure.
export function afterTest(t, callback) {
  if (t.onTestFinished) t.onTestFinished(callback)
  else t.after(callback)
}
