export function chatGPTMethod(value: unknown) {
  return value === "chatgpt-token-sharing" || value === "chatgpt-browser" || value === "chatgpt-headless"
}
