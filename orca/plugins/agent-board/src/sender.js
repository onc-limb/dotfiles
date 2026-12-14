/** @typedef {import('./protocol').SendInput} SendInput */
/** @typedef {import('./protocol').SendResult} SendResult */

/** @param {(input: SendInput) => Promise<SendResult>} send */
export function createSender(send) {
  let text = ''
  let busy = false
  /** @type {SendResult | null} */
  let result = null
  return {
    get text() { return text },
    get busy() { return busy },
    get result() { return result },
    /** @param {string} value */
    setText(value) { text = value },
    /** @param {SendInput['target'] | null} target @param {SendInput['mode']} mode */
    async submit(target, mode) {
      if (!target || busy || !text.trim()) return null
      const submittedText = text
      busy = true
      result = null
      try {
        result = await send({ target, text: submittedText, mode })
        if (result.status === 'accepted' && submittedText === text) text = ''
      } catch (error) {
        result = { status: 'failed', message: error instanceof Error ? error.message : String(error) }
      } finally {
        busy = false
      }
      return result
    }
  }
}
