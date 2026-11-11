import { describe, expect, it } from 'vitest';
import {
  ALLOWED_TRANSITIONS,
  canRetry,
  canTransition,
  createJob,
  compareJobs,
  executeJob,
  InvalidJobTransitionError,
  MAX_JOB_ATTEMPTS,
  nextStateAfterFailure,
  selectJobs,
  transition,
  type Job,
  type JobStatus,
} from '../../../src/domain/jobs/job.js';

/**
 * Tests del dominio de trabajos en background.
 *
 * El dominio es puro: la maquina de estados, el limite de reintentos y el
 * orden de la cola se prueban sin Redis ni sin workers.
 */

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    ...createJob('job_1', 'generate-report', { reportId: 1 }),
    ...overrides,
  };
}

describe('dominio: maquina de estados', () => {
  it('declara las transiciones validas', () => {
    expect(ALLOWED_TRANSITIONS.pending).toEqual(['running']);
    expect(ALLOWED_TRANSITIONS.running).toEqual(['completed', 'failed']);
    expect(ALLOWED_TRANSITIONS.failed).toEqual(['pending']);
    expect(ALLOWED_TRANSITIONS.completed).toEqual([]);
  });

  it('permite las transiciones validas', () => {
    expect(canTransition('pending', 'running')).toBe(true);
    expect(canTransition('running', 'completed')).toBe(true);
    expect(canTransition('running', 'failed')).toBe(true);
    expect(canTransition('failed', 'pending')).toBe(true);
  });

  it('rechaza las transiciones invalidas', () => {
    expect(canTransition('pending', 'completed')).toBe(false);
    expect(canTransition('completed', 'pending')).toBe(false);
    expect(canTransition('running', 'pending')).toBe(false);
    expect(canTransition('completed', 'running')).toBe(false);
  });

  it('completed es terminal', () => {
    for (const to of ['pending', 'running', 'failed'] as JobStatus[]) {
      expect(canTransition('completed', to)).toBe(false);
    }
  });

  it('la transicion devuelve el estado destino', () => {
    expect(transition('pending', 'running')).toBe('running');
  });

  it('la transicion invalida lanza con las validas en el mensaje', () => {
    try {
      transition('pending', 'completed');
      expect.unreachable('deberia lanzar');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidJobTransitionError);
      const err = error as InvalidJobTransitionError;
      expect(err.from).toBe('pending');
      expect(err.to).toBe('completed');
      // El mensaje dice que transiciones eran validas: sin eso, el error
      // no ayuda a corregir el codigo.
      expect(err.message).toContain('running');
    }
  });
});

describe('dominio: reintentos', () => {
  it('un trabajo fallido con intentos disponibles se reencola', () => {
    const job = makeJob({ status: 'failed', attempt: 1 });
    expect(canRetry(job)).toBe(true);
    expect(nextStateAfterFailure(job)).toBe('pending');
  });

  it('un trabajo que agoto los intentos no se reencola', () => {
    const job = makeJob({ status: 'failed', attempt: MAX_JOB_ATTEMPTS });
    expect(canRetry(job)).toBe(false);
    expect(() => nextStateAfterFailure(job)).toThrow();
  });

  it('un trabajo completado nunca se reencola', () => {
    expect(canRetry(makeJob({ status: 'completed', attempt: 1 }))).toBe(false);
  });

  it('un trabajo en curso no se reencola todavia', () => {
    expect(canRetry(makeJob({ status: 'running', attempt: 1 }))).toBe(false);
  });
});

describe('dominio: ejecucion de un trabajo', () => {
  it('aplica pending -> running -> completed en el exito', async () => {
    const job = createJob('job_1', 'generate-report', {});
    const result = await executeJob(job, async () => undefined);

    expect(result.succeeded).toBe(true);
    expect(result.job.status).toBe('completed');
    expect(result.job.attempt).toBe(1);
  });

  it('aplica pending -> running -> failed en el error', async () => {
    const job = createJob('job_1', 'generate-report', {});
    const result = await executeJob(job, async () => {
      throw new Error('boom');
    });

    expect(result.succeeded).toBe(false);
    expect(result.job.status).toBe('failed');
    expect(result.job.lastError).toBe('boom');
  });

  it('el error de un fallo no-Error se serializa como texto', async () => {
    const job = createJob('job_1', 'generate-report', {});
    const result = await executeJob(job, async () => {
      throw 'string plano';
    });

    expect(result.job.lastError).toBe('string plano');
  });

  it('incrementa el contador de intentos', async () => {
    const job = createJob('job_1', 'generate-report', {});
    const first = await executeJob(job, async () => undefined);
    expect(first.job.attempt).toBe(1);

    // Un reintento pasa por 'pending' antes de volver a 'running': la
    // transicion failed -> running no existe, y por eso el worker reencola
    // el trabajo ya en estado 'pending'.
    const failed = { ...first.job, status: 'failed' as const };
    const requeued = { ...failed, status: nextStateAfterFailure(failed) };
    expect(requeued.status).toBe('pending');

    const second = await executeJob(requeued, async () => undefined);
    expect(second.job.attempt).toBe(2);
    expect(second.job.status).toBe('completed');
  });

  it('rechaza ejecutar directamente un trabajo fallido', () => {
    // El flujo es failed -> pending -> running. Intentar ejecutar un trabajo
    // que fallo, sin pasarlo por pending, es un error de programacion.
    const failed = makeJob({ status: 'failed', attempt: 1 });
    expect(() => transition(failed.status, 'running')).toThrow(InvalidJobTransitionError);
  });

  it('no muta el trabajo original', async () => {
    const job = createJob('job_1', 'generate-report', {});
    const result = await executeJob(job, async () => undefined);

    // El dominio es inmutable: quien llama conserva su objeto intacto.
    expect(job.status).toBe('pending');
    expect(job.attempt).toBe(0);
    expect(result.job).not.toBe(job);
  });
});

describe('dominio: orden de la cola', () => {
  it('prioriza por prioridad antes que por antiguedad', () => {
    const old = createJob('a', 'generate-report', {}, 'normal', new Date('2026-01-01'));
    const high = createJob('b', 'generate-report', {}, 'high', new Date('2026-06-01'));

    expect(compareJobs(high, old)).toBeLessThan(0);
    expect(compareJobs(old, high)).toBeGreaterThan(0);
  });

  it('a igual prioridad, el mas antiguo va primero', () => {
    const old = createJob('a', 'generate-report', {}, 'normal', new Date('2026-01-01'));
    const recent = createJob('b', 'generate-report', {}, 'normal', new Date('2026-06-01'));

    // FIFO dentro de la misma prioridad: sin esto, un trabajo viejo queda
    // infinitamente postergado por una oleada de jobs nuevos.
    expect(compareJobs(old, recent)).toBeLessThan(0);
  });

  it('la prioridad alta va antes que la normal y la baja', () => {
    const low = createJob('a', 'generate-report', {}, 'low');
    const normal = createJob('b', 'generate-report', {}, 'normal');
    const high = createJob('c', 'generate-report', {}, 'high');

    const selected = selectJobs([low, normal, high], 3);
    expect(selected.map((j) => j.id)).toEqual(['c', 'b', 'a']);
  });

  it('respeta el limite', () => {
    const jobs = Array.from({ length: 5 }, (_, i) => createJob(`job_${i}`, 'generate-report', {}));
    expect(selectJobs(jobs, 2)).toHaveLength(2);
    expect(selectJobs(jobs, 0)).toHaveLength(0);
    expect(selectJobs(jobs, -1)).toHaveLength(0);
  });

  it('no muta el array recibido', () => {
    const jobs = [
      createJob('b', 'generate-report', {}, 'normal', new Date('2026-06-01')),
      createJob('a', 'generate-report', {}, 'normal', new Date('2026-01-01')),
    ];
    const before = [...jobs];
    selectJobs(jobs, 2);
    expect(jobs).toEqual(before);
  });
});
