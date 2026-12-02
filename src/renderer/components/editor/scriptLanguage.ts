import { LanguageSupport, StreamLanguage } from '@codemirror/language'

const batchKeywords = /^(?:call|else|endlocal|equ|exist|exit|for|geq|goto|gtr|if|in|leq|lss|neq|not|setlocal|do|defined|errorlevel|cmdextversion)$/i
const batchCommands = /^(?:cd|chdir|cls|copy|del|dir|echo|md|mkdir|move|path|pause|popd|pushd|rd|ren|rename|rmdir|set|shift|start|type|ver|verify)$/i
const batchVariable = /^(?:%~(?:\$\w+:)?[a-z]*\d|%%~(?:\$\w+:)?[a-z]*[a-z]|%%[a-z]|%[0-9*]|%[^%\r\n"]+%|![^!\r\n"]+!)/i

const batchLanguage = StreamLanguage.define({
  name: 'batch',
  startState: () => ({ quoted: false }),
  languageData: { commentTokens: { line: 'REM ' } },
  token(stream, state) {
    if (stream.sol()) state.quoted = false
    if (!state.quoted && stream.sol()) {
      if (stream.match(/^\s*@?(?:rem(?=\s|$)|::)/i)) {
        stream.skipToEnd()
        return 'comment'
      }
      if (stream.match(/^\s*:[^\s:]+/)) return 'labelName'
    }
    if (stream.match(batchVariable)) return 'variableName'
    if (!state.quoted && stream.eatSpace()) return null
    if (stream.eat('^')) {
      stream.next()
      return state.quoted ? 'string' : 'escape'
    }
    if (stream.eat('"')) {
      state.quoted = !state.quoted
      return 'string'
    }
    if (state.quoted) {
      stream.next()
      stream.eatWhile(/[^"%!^]/)
      return 'string'
    }
    const word = stream.match(/^[\w.-]+/)
    if (Array.isArray(word)) {
      if (batchKeywords.test(word[0])) return 'keyword'
      if (batchCommands.test(word[0])) return 'builtin'
      return /^\d+$/.test(word[0]) ? 'number' : null
    }
    stream.next()
    return /[&|<>=()]/.test(stream.current()) ? 'operator' : null
  },
})

export const batchSupport = new LanguageSupport(batchLanguage)
