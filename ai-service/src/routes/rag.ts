import { Router, Request, Response } from 'express';
import { generateQuestionsFromRAG, QuestionConfig } from '../services/rag';
import { generate } from '../services/ollama';
import { z } from 'zod';

export const ragRouter = Router();

const GenerateSchema = z.object({
  subject_id: z.string().uuid(),
  topic_hint: z.string().max(500).default(''),
  configs: z.array(
    z.object({
      type: z.enum(['multiple_choice', 'true_or_false', 'fill_in_the_blank', 'essay', 'matching']),
      difficulty: z.enum(['easy', 'medium', 'hard']),
      count: z.number().int().min(1).max(20),
    }),
  ).min(1),
});

/**
 * POST /api/rag/generate
 * Triggers the full RAG pipeline and returns generated questions.
 * The Go backend calls this, then saves results to Postgres.
 */
ragRouter.post('/generate', async (req: Request, res: Response) => {
  const parsed = GenerateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const { subject_id, topic_hint, configs } = parsed.data;

  try {
    const questions = await generateQuestionsFromRAG(
      subject_id,
      topic_hint,
      configs as QuestionConfig[],
    );

    if (questions.length === 0) {
      return res.status(422).json({
        error: 'The LLM returned no valid questions. Try a different topic, question type, or upload more learning materials.',
      });
    }

    return res.json({ questions });
  } catch (err: any) {
    console.error('RAG generation error:', err);
    const message = err?.message ?? String(err) ?? 'Generation failed';
    return res.status(500).json({ error: message });
  }
});

/**
 * POST /api/rag/fill-choices
 * Given a question and its correct answer, asks the LLM to produce
 * 4 MCQ choices (A–D) with the correct answer embedded as one of them.
 */
ragRouter.post('/fill-choices', async (req: Request, res: Response) => {
  const { question_text, correct_answer } = req.body as {
    question_text?: string;
    correct_answer?: string;
  };

  if (!question_text || !correct_answer) {
    return res.status(400).json({ error: 'question_text and correct_answer are required' });
  }

  const prompt =
    `You are an exam question writer. Generate exactly 4 multiple-choice answer options labeled A, B, C, D for the question below.\n` +
    `One of the options MUST be the correct answer: "${correct_answer}".\n` +
    `The other 3 options should be plausible but incorrect distractors.\n` +
    `Keep each option concise (under 10 words).\n` +
    `IMPORTANT: Write ALL options in ENGLISH only. Do not use Spanish or any other language.\n` +
    `Output ONLY a JSON array — no markdown, no explanation.\n\n` +
    `Question: "${question_text}"\n` +
    `Correct answer: "${correct_answer}"\n\n` +
    `Example format:\n` +
    `[{"key":"A","text":"First option"},{"key":"B","text":"Second option"},{"key":"C","text":"Third option"},{"key":"D","text":"Fourth option"}]`;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = await generate({ prompt, temperature: 0.4 + attempt * 0.15, maxTokens: 300 });

      let parsed: any = null;
      const text = raw.replace(/```json|```/g, '').trim();
      try { parsed = JSON.parse(text); } catch { /* fall through */ }
      if (!parsed) {
        const m = text.match(/\[[\s\S]*\]/);
        if (m) try { parsed = JSON.parse(m[0]); } catch { /* fall through */ }
      }

      if (!Array.isArray(parsed) || parsed.length === 0) continue;

      const choices = parsed
        .map((c: any, i: number) => ({
          key: String.fromCharCode(65 + i),
          text: String(c.text ?? c.value ?? c.answer ?? '').trim(),
        }))
        .filter((c: any) => c.text.length > 0)
        .slice(0, 4);

      if (choices.length === 4 && new Set(choices.map((c: any) => c.text.toLowerCase())).size === 4) {
        let correctIndex = choices.findIndex(
          (choice: any) => choice.text.toLowerCase() === correct_answer.trim().toLowerCase(),
        );
        if (correctIndex === -1) {
          correctIndex = 3;
          choices[correctIndex] = { key: 'D', text: correct_answer.trim() };
        }
        return res.json({ choices, correct_key: choices[correctIndex].key });
      }
    } catch (err: any) {
      console.error(`fill-choices attempt ${attempt + 1} error:`, err?.message ?? err);
    }
  }

  return res.status(422).json({ error: 'Could not generate 4 valid choices after 3 attempts' });
});
