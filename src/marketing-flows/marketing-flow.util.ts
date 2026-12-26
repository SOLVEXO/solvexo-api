/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { isValidObjectId } from 'mongoose';

export const FLOW_TRIGGERS = ['subscribed', 'first_order', 'order_placed', 'abandoned_cart'] as const;
export type FlowTrigger = (typeof FLOW_TRIGGERS)[number];

export const MAX_FLOW_STEPS = 12;
export const MAX_FLOWS_PER_STORE = 20;
const MAX_TOTAL_WAIT_MS = 365 * 86_400_000;

export interface FlowStep {
  id: string;
  type: 'wait' | 'email' | 'condition';
  // wait
  amount?: number;
  unit?: 'hours' | 'days';
  // email
  subject?: string;
  message?: string;
  discountCode?: string | null;
  ctaLabel?: string;
  // condition: carry on only if the person is (or is not) in this saved segment
  segmentId?: string;
  mode?: 'in' | 'not_in';
}

export interface FlowInput { name: string; trigger: FlowTrigger; steps: FlowStep[]; exitOnOrder: boolean }

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

export function waitMs(step: Pick<FlowStep, 'amount' | 'unit'>): number {
  const n = Number(step.amount) || 0;
  return n * (step.unit === 'hours' ? 3_600_000 : 86_400_000);
}

/** Cleans and checks what the browser sent. Returns only known fields; anything wrong is a readable 400. */
export function normalizeFlowInput(input: unknown): FlowInput {
  if (!isObj(input)) throw new BadRequestException('Invalid flow');
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : '';
  if (!name) throw new BadRequestException('Give the flow a name');
  if (!(FLOW_TRIGGERS as readonly string[]).includes(input.trigger)) throw new BadRequestException('Unknown trigger');
  if (!Array.isArray(input.steps) || input.steps.length === 0) throw new BadRequestException('Add at least one step');
  if (input.steps.length > MAX_FLOW_STEPS) throw new BadRequestException(`A flow can have at most ${MAX_FLOW_STEPS} steps`);

  const seen = new Set<string>();
  let total = 0;
  const steps: FlowStep[] = input.steps.map((raw: unknown, i: number) => {
    if (!isObj(raw)) throw new BadRequestException(`Step ${i + 1} is not valid`);
    let id = typeof raw.id === 'string' && /^[a-f0-9]{8}$/.test(raw.id) ? raw.id : '';
    if (!id || seen.has(id)) id = randomBytes(4).toString('hex');
    seen.add(id);

    if (raw.type === 'wait') {
      const unit = raw.unit === 'hours' ? 'hours' : raw.unit === 'days' ? 'days' : null;
      const amount = Number(raw.amount);
      if (!unit || !Number.isInteger(amount)) throw new BadRequestException(`Step ${i + 1}: choose how long to wait`);
      if (amount < 1 || (unit === 'hours' && amount > 720) || (unit === 'days' && amount > 90)) {
        throw new BadRequestException(`Step ${i + 1}: wait between 1 and ${unit === 'hours' ? '720 hours' : '90 days'}`);
      }
      total += waitMs({ amount, unit });
      return { id, type: 'wait', amount, unit };
    }
    if (raw.type === 'email') {
      const subject = typeof raw.subject === 'string' ? raw.subject.trim().slice(0, 200) : '';
      const message = typeof raw.message === 'string' ? raw.message.trim().slice(0, 5000) : '';
      if (!subject) throw new BadRequestException(`Step ${i + 1}: the email needs a subject`);
      if (!message) throw new BadRequestException(`Step ${i + 1}: the email needs a message`);
      const code = typeof raw.discountCode === 'string' && raw.discountCode.trim() ? raw.discountCode.trim().toUpperCase().slice(0, 60) : null;
      const ctaLabel = typeof raw.ctaLabel === 'string' && raw.ctaLabel.trim() ? raw.ctaLabel.trim().slice(0, 40) : 'Shop now';
      return { id, type: 'email', subject, message, discountCode: code, ctaLabel };
    }
    if (raw.type === 'condition') {
      if (typeof raw.segmentId !== 'string' || !isValidObjectId(raw.segmentId)) throw new BadRequestException(`Step ${i + 1}: pick a saved customer segment`);
      return { id, type: 'condition', segmentId: raw.segmentId, mode: raw.mode === 'not_in' ? 'not_in' : 'in' };
    }
    throw new BadRequestException(`Step ${i + 1}: unknown step type`);
  });

  if (total > MAX_TOTAL_WAIT_MS) throw new BadRequestException('The waits add up to more than a year');
  if (!steps.some((s) => s.type === 'email')) throw new BadRequestException('A flow needs at least one email step');
  if (steps[steps.length - 1].type !== 'email') throw new BadRequestException('End the flow with an email (a wait or condition at the end does nothing)');
  // Leave the flow once the person buys from this store. Default ON for an abandoned-cart flow (stop nagging a buyer), OFF for the others.
  const exitOnOrder = typeof input.exitOnOrder === 'boolean' ? input.exitOnOrder : input.trigger === 'abandoned_cart';
  return { name, trigger: input.trigger as FlowTrigger, steps, exitOnOrder };
}
