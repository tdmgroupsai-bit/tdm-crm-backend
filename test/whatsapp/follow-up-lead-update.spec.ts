import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { LeadProgressStage, LeadStatus, TaskType } from '@prisma/client';
import { WhatsAppBroadcastSenderService } from '../../src/modules/whatsapp-integration/services/whatsapp-broadcast-sender.service';

type Row = Record<string, any>;

/** The sender with a prisma fake that records lead updates and logs, and an auto-task fake. */
function makeSender() {
  const state = { updates: [] as Row[], logs: [] as Row[], synced: [] as Row[] };
  const prisma: any = {
    lead: {
      update: async ({ where, data }: Row) => {
        state.updates.push(data);
        return { id: where.id, organizationId: 'org-1', fullName: 'Rahul Sharma', phone: '+919800000001', leadNumber: 1, assignedToId: 'agent-1' };
      },
    },
    leadActivityLog: { create: async ({ data }: Row) => state.logs.push(data) },
  };
  const autoTasks: any = {
    sync: async (kind: TaskType, lead: Row, actorId: string, dueAt: Date) => state.synced.push({ kind, lead, actorId, dueAt }),
  };
  const sender = new WhatsAppBroadcastSenderService(prisma, {} as any, {} as any, {} as any, autoTasks);
  const update = (broadcast: Row, lead: Row, sentAt = new Date('2026-11-27T06:00:00Z')) =>
    (sender as any).updateLeadAfterFollowUp(
      { id: 'b-1', templateName: 'property_follow_up', createdById: 'admin-1', createdBy: { email: 'a@x.dev' }, nextFollowUpInDays: null, attachBrochure: false, ...broadcast },
      { id: 'lead-1', ...lead },
      sentAt,
    );
  return { state, update };
}

describe('a sent WhatsApp follow-up updates the lead', () => {
  it('with the brochure: an early lead moves to "WhatsApp details sent"', async () => {
    const { state, update } = makeSender();
    await update({ attachBrochure: true }, { status: LeadStatus.ASSIGNED, progressStage: null });
    assert.equal(state.updates[0].status, LeadStatus.IN_PROGRESS);
    assert.equal(state.updates[0].progressStage, LeadProgressStage.WHATSAPP_DETAILS_SENT);
    assert.match(state.logs[0].description, /WHATSAPP_DETAILS_SENT/);
  });

  it('with the brochure: "Follow-up sent" moves on to "WhatsApp details sent"', async () => {
    const { state, update } = makeSender();
    await update({ attachBrochure: true }, { status: LeadStatus.IN_PROGRESS, progressStage: LeadProgressStage.FOLLOW_UP_SENT });
    assert.equal(state.updates[0].progressStage, LeadProgressStage.WHATSAPP_DETAILS_SENT);
  });

  it('without the brochure: "Follow-up sent", and "WhatsApp details sent" never steps back', async () => {
    const early = makeSender();
    await early.update({ attachBrochure: false }, { status: LeadStatus.IN_PROGRESS, progressStage: LeadProgressStage.CONTACTED });
    assert.equal(early.state.updates[0].progressStage, LeadProgressStage.FOLLOW_UP_SENT);

    const later = makeSender();
    await later.update({ attachBrochure: false }, { status: LeadStatus.IN_PROGRESS, progressStage: LeadProgressStage.WHATSAPP_DETAILS_SENT });
    assert.equal(later.state.updates[0].progressStage, undefined);
    assert.ok(later.state.updates[0].lastContactedAt);
  });

  it('keeps a later stage (site visit) as it is', async () => {
    const { state, update } = makeSender();
    await update({ attachBrochure: true }, { status: LeadStatus.IN_PROGRESS, progressStage: LeadProgressStage.SITE_VISIT_SCHEDULED });
    assert.equal(state.updates[0].progressStage, undefined);
    assert.equal(state.updates[0].status, undefined);
  });

  it('moving the next follow-up puts it in My To-Do, like setting it on the lead', async () => {
    const { state, update } = makeSender();
    const sentAt = new Date('2026-11-27T06:00:00Z');
    await update({ nextFollowUpInDays: 3 }, { status: LeadStatus.ASSIGNED, progressStage: null }, sentAt);
    assert.equal(state.synced.length, 1);
    assert.equal(state.synced[0].kind, TaskType.FOLLOW_UP);
    assert.equal(state.synced[0].lead.assignedToId, 'agent-1');
    assert.equal(state.synced[0].actorId, 'admin-1');
    assert.equal(state.synced[0].dueAt.toISOString(), '2026-11-30T06:00:00.000Z');
  });

  it('no next follow-up chosen: no task', async () => {
    const { state, update } = makeSender();
    await update({ nextFollowUpInDays: null }, { status: LeadStatus.ASSIGNED, progressStage: null });
    assert.equal(state.synced.length, 0);
  });
});
