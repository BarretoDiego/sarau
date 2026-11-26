/** Exemplos iniciais do Modo Código (subconjunto compatível com o Strudel, codigo.md §3). */
export const EXAMPLES: { title: string; detail: string; code: string }[] = [
  {
    title: 'Beat básico',
    detail: 'Bumbo, caixa e chimbal · banco A',
    code: `// Duplas aspas = mini-notação. Avalie e toque.
setbpm(92)
stack(
  s("bd*2 [~ bd] ~ bd").gain(1),
  s("~ sd ~ sd").gain(0.9),
  s("hh*8").gain("<0.6 0.8>").degradeBy(0.1)
).pads(0)`,
  },
  {
    title: 'Euclidiano',
    detail: 'Ritmo distribuído em oito passos · banco A',
    code: `stack(
  s("bd(3,8)"),
  s("sd(2,8,2)"),
  s("hh*4").every(4, x => x.fast(2))
).pads(0)`,
  },
  {
    title: 'Melodia',
    detail: 'Notas e efeito de eco · prévia visual',
    code: `note("<c3 e3 g3 b3> [e3 g3]")
  .off(0.125, x => x.gain(0.5))
  .inst("violao")`,
  },
];
