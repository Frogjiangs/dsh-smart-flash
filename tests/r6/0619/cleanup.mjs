// Both runners supply per-test cleanup, with different context methods.
export function afterTest(context, cleanup) {
  if (context.onTestFinished) context.onTestFinished(cleanup)
  else context.after(cleanup)
}
