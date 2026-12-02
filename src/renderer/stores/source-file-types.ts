import { LanguageDescription } from '@codemirror/language'
import { languages } from '@codemirror/language-data'

// Select source formats explicitly: the upstream catalog also contains extensions
// used by non-text files (for example .nb) and formats Looma handles separately.
const extensionsByLanguage: Record<string, string> = {
  C: 'c h ino',
  'C++': 'cc cpp cxx c++ hh hpp hxx h++ ipp tpp',
  'C#': 'cs',
  'F#': 'fs fsx fsi',
  'VB.NET': 'vb',
  'Objective-C': 'm',
  'Objective-C++': 'mm',
  Java: 'java', Kotlin: 'kt kts', Scala: 'scala sc', Groovy: 'groovy gradle',
  Go: 'go', Rust: 'rs', Swift: 'swift', Dart: 'dart',
  Python: 'py pyw pyi bzl', Cython: 'pyx pxd pxi', Ruby: 'rb rake gemspec',
  PHP: 'php php3 php4 php5 php7 php8 phtml', Perl: 'pl pm', Lua: 'lua',
  JavaScript: 'js mjs cjs', JSX: 'jsx', TypeScript: 'ts mts cts', TSX: 'tsx',
  HTML: 'html htm xhtml', CSS: 'css', SCSS: 'scss', Sass: 'sass', LESS: 'less', Vue: 'vue',
  Shell: 'sh bash zsh ksh', PowerShell: 'ps1 psd1 psm1', VBScript: 'vbs',
  Haskell: 'hs', Clojure: 'clj cljc', ClojureScript: 'cljs', 'Common Lisp': 'lisp el',
  Scheme: 'scm', OCaml: 'ml mli mll mly', Erlang: 'erl hrl', Julia: 'jl', R: 'r',
  Fortran: 'f for f77 f90 f95 f03 f08', Pascal: 'pas', D: 'd',
  SQL: 'sql', JSON: 'json', YAML: 'yaml yml', TOML: 'toml', XML: 'xml xsl xslt xsd',
  'Properties files': 'ini properties', ProtoBuf: 'proto', CMake: 'cmake',
  Jinja: 'j2 jinja jinja2', Liquid: 'liquid', Pug: 'pug jade',
  WebAssembly: 'wat wast', diff: 'diff patch', LaTeX: 'tex ltx',
}

const sourceByExtension = new Map<string, LanguageDescription>()
const sourceByName = new Map(languages.map(language => [language.name, language]))
for (const [name, extensions] of Object.entries(extensionsByLanguage)) {
  const language = sourceByName.get(name)
  if (language) for (const extension of extensions.split(' ')) sourceByExtension.set(extension, language)
}

const batch = LanguageDescription.of({
  name: 'Windows Batch',
  load: () => import('../components/editor/scriptLanguage').then(module => module.batchSupport),
})
sourceByExtension.set('bat', batch)
sourceByExtension.set('cmd', batch)
sourceByExtension.set('svelte', LanguageDescription.of({
  name: 'Svelte',
  load: () => import('@replit/codemirror-lang-svelte').then(module => module.svelte()),
}))

const sourceFilenameAliases = new Map([
  ['dockerfile', 'Dockerfile'], ['containerfile', 'Dockerfile'],
  ['cmakelists.txt', 'CMake'], ['gemfile', 'Ruby'], ['rakefile', 'Ruby'],
  ['jenkinsfile', 'Groovy'], ['.bashrc', 'Shell'], ['.zshrc', 'Shell'],
])

export function getSourceLanguage(path: string): LanguageDescription | undefined {
  const name = path.split(/[\\/]/).pop()?.toLowerCase() || ''
  const alias = sourceFilenameAliases.get(name)
  if (alias) return sourceByName.get(alias)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? sourceByExtension.get(name.slice(dot + 1)) : undefined
}
