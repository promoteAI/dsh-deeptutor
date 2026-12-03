/**
 * Unit tests for the quiz schema strict-validation module.
 * Run: node --test tests/host/test-quiz-schema.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { validateQuestion, validateQuiz } from '../../deeptutor-plugin/src/quiz-schema.mjs';

/** A minimal fully-valid question. */
function validQuestion(overrides = {}) {
  return {
    id: 'q-001',
    stem: 'What does the Fourier transform do?',
    options: ['Heats signals', 'Decomposes into frequencies', 'Multiplies signals', 'Ignores signals'],
    correctIndex: 1,
    explanation: 'FT maps the time domain to the frequency domain.',
    ...overrides,
  };
}

function validQuiz(overrides = {}) {
  return {
    topic: 'fourier',
    questions: [validQuestion(), validQuestion({ id: 'q-002', stem: 'Second stem.' })],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// validateQuestion
// ---------------------------------------------------------------------------

describe('validateQuestion', () => {
  test('a fully valid question passes with no issues', () => {
    const { ok, issues } = validateQuestion(validQuestion());
    assert.equal(ok, true);
    assert.deepEqual(issues, []);
  });

  test('missing id fails', () => {
    const q = validQuestion();
    delete q.id;
    const { ok, issues } = validateQuestion(q);
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('id')));
  });

  test('blank id (whitespace only) fails', () => {
    const { ok } = validateQuestion(validQuestion({ id: '   ' }));
    assert.equal(ok, false);
  });

  test('missing stem fails', () => {
    const q = validQuestion();
    delete q.stem;
    const { ok, issues } = validateQuestion(q);
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('stem')));
  });

  test('options of length 3 fail', () => {
    const { ok, issues } = validateQuestion(validQuestion({ options: ['a', 'b', 'c'] }));
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('exactly 4')));
  });

  test('options of length 5 fail', () => {
    const { ok } = validateQuestion(validQuestion({ options: ['a', 'b', 'c', 'd', 'e'] }));
    assert.equal(ok, false);
  });

  test('options with an empty string entry fails with the index named', () => {
    const { ok, issues } = validateQuestion(
      validQuestion({ options: ['a', '', 'c', 'd'] }),
    );
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('index 1')));
  });

  test('non-array options fail', () => {
    const { ok, issues } = validateQuestion(validQuestion({ options: 'abcd' }));
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('exactly 4')));
  });

  test('correctIndex below 0 fails', () => {
    const { ok, issues } = validateQuestion(validQuestion({ correctIndex: -1 }));
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('correctIndex')));
  });

  test('correctIndex above 3 fails', () => {
    const { ok, issues } = validateQuestion(validQuestion({ correctIndex: 4 }));
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('correctIndex')));
  });

  test('non-integer correctIndex fails', () => {
    const { ok } = validateQuestion(validQuestion({ correctIndex: 1.5 }));
    assert.equal(ok, false);
  });

  test('non-numeric correctIndex fails', () => {
    const { ok } = validateQuestion(validQuestion({ correctIndex: '1' }));
    assert.equal(ok, false);
  });

  test('missing explanation fails', () => {
    const q = validQuestion();
    delete q.explanation;
    const { ok, issues } = validateQuestion(q);
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('explanation')));
  });

  test('blank explanation fails', () => {
    const { ok } = validateQuestion(validQuestion({ explanation: '  \n  ' }));
    assert.equal(ok, false);
  });

  test('boundary correctIndex 0 and 3 both pass', () => {
    assert.equal(validateQuestion(validQuestion({ correctIndex: 0 })).ok, true);
    assert.equal(validateQuestion(validQuestion({ correctIndex: 3 })).ok, true);
  });
});

// ---------------------------------------------------------------------------
// validateQuiz
// ---------------------------------------------------------------------------

describe('validateQuiz', () => {
  test('a fully valid quiz passes', () => {
    const { ok, issues, normalized } = validateQuiz(validQuiz());
    assert.equal(ok, true);
    assert.deepEqual(issues, []);
    assert.equal(normalized.topic, 'fourier');
    assert.equal(normalized.questions.length, 2);
    assert.equal(normalized.questions[0].id, 'q-001');
  });

  test('missing topic is tolerated (topic is optional)', () => {
    const { ok, normalized } = validateQuiz({ questions: [validQuestion()] });
    assert.equal(ok, true, 'topic is not in the required field set');
    assert.equal(normalized.topic, '');
  });

  test('empty questions array fails', () => {
    const { ok, issues } = validateQuiz(validQuiz({ questions: [] }));
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('questions')));
  });

  test('missing questions array fails', () => {
    const { ok, issues } = validateQuiz(validQuiz({ questions: undefined }));
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.includes('questions')));
  });

  test('invalid question is reported with its index', () => {
    const quiz = validQuiz({
      questions: [validQuestion(), validQuestion({ id: 'q-002', correctIndex: 9 })],
    });
    const { ok, issues } = validateQuiz(quiz);
    assert.equal(ok, false);
    assert.ok(issues.some((i) => i.startsWith('question[1]') && i.includes('correctIndex')));
  });

  test('normalization clamps options to 4 and pads short arrays', () => {
    const quiz = validQuiz({
      // short options → recoverable; normalization pads to 4
      questions: [validQuestion({ options: ['only one'] })],
    });
    const { normalized } = validateQuiz(quiz);
    assert.deepEqual(normalized.questions[0].options, ['only one', '', '', '']);
  });

  test('normalization truncates options longer than 4', () => {
    const { normalized } = validateQuiz(validQuiz({
      questions: [validQuestion({ options: ['a', 'b', 'c', 'd', 'e', 'f'] })],
    }));
    assert.equal(normalized.questions[0].options.length, 4);
  });

  test('normalization clamps an out-of-range correctIndex to 0', () => {
    const { normalized } = validateQuiz(validQuiz({
      questions: [validQuestion({ correctIndex: 42 })],
    }));
    assert.equal(normalized.questions[0].correctIndex, 0);
  });

  test('normalization keeps a valid correctIndex untouched', () => {
    const { normalized } = validateQuiz(validQuiz({
      questions: [validQuestion({ correctIndex: 2 })],
    }));
    assert.equal(normalized.questions[0].correctIndex, 2);
  });

  test('normalization synthesizes ids for missing ones', () => {
    const q = validQuestion();
    delete q.id;
    const { normalized } = validateQuiz(validQuiz({ questions: [q] }));
    assert.match(normalized.questions[0].id, /^q-\d+$/);
  });

  test('null/undefined quiz payload fails gracefully', () => {
    const r1 = validateQuiz(null);
    assert.equal(r1.ok, false);
    assert.ok(r1.issues.length > 0);
    const r2 = validateQuiz(undefined);
    assert.equal(r2.ok, false);
    assert.ok(r2.issues.length > 0);
  });
});
