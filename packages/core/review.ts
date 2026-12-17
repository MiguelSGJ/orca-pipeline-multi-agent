import { envelopesIn } from './envelope'
import type { FailureInfo, ReviewResult } from './types'

export function validateReview(value: unknown): ReviewResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('O veredito da revisão precisa ser um objeto com version 1')
  const review = value as Record<string, unknown>
  if (review.version !== 1 || !['SHIP', 'FIX-FIRST', 'BLOCKED'].includes(String(review.verdict)) || typeof review.findings !== 'string' || !review.findings.trim() || review.findings.length > 12_000) throw new Error('A revisão exige version 1, veredito SHIP/FIX-FIRST/BLOCKED e de 1 a 12000 caracteres de evidência')
  return { version: 1, verdict: review.verdict as ReviewResult['verdict'], findings: review.findings }
}

export const MISSING_REVIEW = 'O revisor terminou sem devolver o veredito em JSON (pipelineReview versão 1)'

/**
 * The explicit verdict in a reviewer's text, or undefined when there is none.
 * Prose such as "SHIP: looks fine" is never a verdict, and two different
 * verdicts in one text are refused instead of choosing one.
 */
export function findReview(text: string): ReviewResult | undefined {
  const reviews: ReviewResult[] = []
  let invalid: unknown
  for (const envelope of envelopesIn(text, 'pipelineReview')) {
    try { reviews.push(validateReview(envelope.pipelineReview)) } catch (error) { invalid = error }
  }
  if (new Set(reviews.map(review => review.verdict)).size > 1) throw new Error('O revisor devolveu vereditos diferentes na mesma resposta; nenhum foi aceito')
  if (!reviews.length && invalid) throw invalid
  return reviews.at(-1)
}

export function reviewFromText(text: string): ReviewResult {
  const review = findReview(text)
  if (!review) throw new Error(MISSING_REVIEW)
  return review
}

// The example keeps the three verdicts together on purpose: it is not a valid
// verdict, so quoting this prompt can never approve anything.
export const reviewInstructions = `Revisão independente: não altere arquivos do projeto. Examine o resultado do autor e os arquivos reais.

Formato obrigatório do veredito. O pipeline lê somente este JSON; SHIP escrito em texto comum não é aceito:
{"pipelineReview":{"version":1,"verdict":"SHIP|FIX-FIRST|BLOCKED","findings":"evidências concretas e resumo da revisão"}}
Em "verdict" escreva só um destes valores: SHIP (aprovado), FIX-FIRST (pede correção em um passo separado) ou BLOCKED (rejeita o trabalho). Não acrescente outros campos e feche as duas chaves no final.

Onde entregar:
- Se a ferramenta submit_review existir, use-a antes de terminar.
- Se você termina com "orca orchestration send --type worker_done", coloque esse JSON no --body, no lugar do resumo de três frases. Para não ter problema com aspas, prefira --body-file - com um heredoc (<<'JSON'). Uma revisão concluída usa --outcome succeeded qualquer que seja o veredito; failed significa apenas que você não conseguiu revisar.
- Caso contrário, devolva o JSON como resposta final.

Não invente falhas de comando para expressar um veredito.`

export function failureInfo(value: unknown): FailureInfo | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const failure = value as Record<string, unknown>
  if (failure.version !== 1 || !['executor', 'validation', 'acceptance', 'review', 'cancellation'].includes(String(failure.phase)) || !['quota', 'rate-limit', 'context', 'auth', 'network', 'unknown'].includes(String(failure.kind)) || typeof failure.message !== 'string') return undefined
  return { version: 1, phase: failure.phase as FailureInfo['phase'], kind: failure.kind as FailureInfo['kind'], message: failure.message.slice(0, 12_000) }
}
