// Use a conservative input-size bound; reserve room for the chat template,
// JSON schema and the reply. Always remove complete user/assistant pairs.
export async function fitConversation(messages, countTokens, budget) {
  const fitted = [...messages];
  const size = async () => (await countTokens(fitted.map((m) => m.content).join("\n"))) + fitted.length * 64;
  while (await size() > budget) {
    if (fitted.length <= 2) throw new Error("Session context is too large for this model; shorten the message or memory note.");
    fitted.splice(1, 2);
  }
  return fitted;
}
