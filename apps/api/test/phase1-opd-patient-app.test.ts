import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { authService } from '../src/modules/auth/auth.service.js';
import { consoleSmsProvider } from '../src/services/sms/sms.service.js';
import { addDays, localDate, dayOfWeek, dateOnly } from '../src/lib/facility-time.js';
import { SYSTEM_ROLES } from '@chikitsaalye/types';
import { prisma } from '@chikitsaalye/database';

const app = createApp();
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

/** Next date (from tomorrow) that falls Monday-Saturday, when the seeded doctors run OPD. */
function nextOpdDate(from = 1): string {
  let d = addDays(localDate(), from);
  while (dayOfWeek(d) === 0) d = addDays(d, 1);
  return d;
}

const lastOtp = (phone: string) => [...consoleSmsProvider.sent].reverse().find((s) => s.phone === phone)?.code as string;

describe('Phase 1: appointments, OPD consultation and patient app', () => {
  let deskToken = '';
  let doctorToken = '';
  let nurseToken = '';
  let adminToken = '';
  let patientId = '';
  const date = nextOpdDate();

  beforeAll(async () => {
    deskToken = await authService.createTestToken(SYSTEM_ROLES.REGISTRATION_DESK, { id: 'p1_desk' });
    doctorToken = await authService.createTestToken(SYSTEM_ROLES.DOCTOR, { id: 'usr_doctor_sharma' });
    nurseToken = await authService.createTestToken(SYSTEM_ROLES.NURSE, { id: 'p1_nurse' });
    adminToken = await authService.createTestToken(SYSTEM_ROLES.SUPER_ADMIN, { id: 'p1_admin' });

    const res = await request(app)
      .post('/api/v1/patients')
      .set(auth(deskToken))
      .send({
        firstName: 'Kamla',
        lastName: 'Devi',
        gender: 'FEMALE',
        dateOfBirth: '1968-03-15',
        bloodGroup: 'B_POSITIVE',
        contacts: [{ type: 'PHONE', value: '+91 94150 11111', isPrimary: true }],
        identifiers: [],
        allergies: [{ allergen: 'Penicillin', allergenType: 'DRUG', severity: 'SEVERE', status: 'ACTIVE' }],
      });
    expect(res.status).toBe(201);
    patientId = res.body.data.id;
  });

  describe('Scheduling and booking (desk)', () => {
    it('lists bookable doctors with their departments', async () => {
      const res = await request(app).get('/api/v1/appointments/doctors').set(auth(deskToken));
      expect(res.status).toBe(200);
      const sharma = res.body.data.find((d: any) => d.id === 'doc-sharma');
      expect(sharma.name).toBe('Dr. S. K. Sharma');
      expect(sharma.departmentName).toBe('General Medicine');
    });

    it('returns 15-minute slots for a working day', async () => {
      const res = await request(app).get(`/api/v1/appointments/availability?doctorId=doc-sharma&date=${date}`).set(auth(deskToken));
      expect(res.status).toBe(200);
      expect(res.body.data.slots.length).toBe(16); // 09:00-13:00
      expect(res.body.data.slots[0].time).toBe('09:00');
    });

    it('books, assigns token 1, and refuses the same slot twice', async () => {
      const book = await request(app)
        .post('/api/v1/appointments')
        .set(auth(deskToken))
        .send({ patientId, doctorId: 'doc-sharma', date, time: '09:00', reason: 'Fever and cough' });
      expect(book.status).toBe(201);
      expect(book.body.data.tokenNumber).toBe(1);
      expect(book.body.data.appointmentNumber).toMatch(/^APT-\d{4}-\d{6}$/);

      const other = await request(app)
        .post('/api/v1/patients')
        .set(auth(deskToken))
        .send({ firstName: 'Ram', lastName: 'Lal', gender: 'MALE', dateOfBirth: '1980-01-01', contacts: [{ type: 'PHONE', value: '9415022222', isPrimary: true }], identifiers: [] });
      const clash = await request(app)
        .post('/api/v1/appointments')
        .set(auth(deskToken))
        .send({ patientId: other.body.data.id, doctorId: 'doc-sharma', date, time: '09:00', reason: 'Checkup' });
      expect(clash.status).toBe(409);

      const slots = await request(app).get(`/api/v1/appointments/availability?doctorId=doc-sharma&date=${date}`).set(auth(deskToken));
      expect(slots.body.data.slots[0].available).toBe(false);
    });

    it('concurrent bookings of the last place in a slot: exactly one wins', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const p = await request(app)
          .post('/api/v1/patients')
          .set(auth(deskToken))
          .send({ firstName: `Race${i}`, lastName: 'Test', gender: 'MALE', dateOfBirth: '1990-01-01', contacts: [{ type: 'PHONE', value: `94150333${i}0`, isPrimary: true }], identifiers: [] });
        ids.push(p.body.data.id);
      }
      const results = await Promise.all(
        ids.map((id) =>
          request(app).post('/api/v1/appointments').set(auth(deskToken)).send({ patientId: id, doctorId: 'doc-sharma', date, time: '09:15', reason: 'Race' })
        )
      );
      expect(results.filter((r) => r.status === 201).length).toBe(1);
      expect(results.filter((r) => r.status === 409).length).toBe(3);
    });

    it('refuses a second booking for the same patient, doctor and day', async () => {
      const res = await request(app)
        .post('/api/v1/appointments')
        .set(auth(deskToken))
        .send({ patientId, doctorId: 'doc-sharma', date, time: '10:00', reason: 'Again' });
      expect(res.status).toBe(409);
    });

    it('refuses dates in the past, on Sundays (no session) and beyond 30 days', async () => {
      const past = await request(app).post('/api/v1/appointments').set(auth(deskToken)).send({ patientId, doctorId: 'doc-gupta', date: addDays(localDate(), -1), time: '09:00', reason: 'x x' });
      expect(past.status).toBe(400);
      let sunday = addDays(localDate(), 1);
      while (dayOfWeek(sunday) !== 0) sunday = addDays(sunday, 1);
      const sun = await request(app).post('/api/v1/appointments').set(auth(deskToken)).send({ patientId, doctorId: 'doc-gupta', date: sunday, time: '09:00', reason: 'x x' });
      expect(sun.status).toBe(400);
      const far = await request(app).post('/api/v1/appointments').set(auth(deskToken)).send({ patientId, doctorId: 'doc-gupta', date: addDays(localDate(), 45), time: '09:00', reason: 'x x' });
      expect(far.status).toBe(400);
    });

    it('doctor leave blocks new bookings for that day', async () => {
      // A day no other test books doc-gupta on (they use 1-8 days ahead), so skipping Sunday never makes them collide.
      const leaveDate = nextOpdDate(14);
      const leave = await request(app).post('/api/v1/appointments/schedules/doc-gupta/leave').set(auth(adminToken)).send({ date: leaveDate, reason: 'Conference' });
      expect(leave.status).toBe(201);
      const avail = await request(app).get(`/api/v1/appointments/availability?doctorId=doc-gupta&date=${leaveDate}`).set(auth(deskToken));
      expect(avail.body.data.onLeave).toBe(true);
    });

    it('nurses cannot change doctor timetables', async () => {
      const res = await request(app).put('/api/v1/appointments/schedules/doc-sharma').set(auth(nurseToken)).send({ sessions: [] });
      expect(res.status).toBe(403);
    });

    it('reschedules to a free slot and frees the old one', async () => {
      const list = await request(app).get(`/api/v1/appointments?patientId=${patientId}&date=${date}`).set(auth(deskToken));
      const appt = list.body.data[0];
      const res = await request(app).post(`/api/v1/appointments/${appt.id}/reschedule`).set(auth(deskToken)).send({ date, time: '11:00' });
      expect(res.status).toBe(200);
      expect(res.body.data.time).toBe('11:00');
      const old = await request(app).get(`/api/v1/appointments/${appt.id}`).set(auth(deskToken));
      expect(old.body.data.status).toBe('CANCELLED');
    });
  });

  describe('Same-day OPD flow: check-in -> consultation -> completion', () => {
    let apptId = '';
    let encounterId = '';

    beforeAll(async () => {
      // A booking for today whose slot has started, created directly so the test does not
      // depend on the time of day it runs at.
      const today = localDate();
      const appt = await prisma.appointment.create({
        data: {
          appointmentNumber: `APT-TEST-${Date.now()}`,
          patientId,
          doctorId: 'doc-sharma',
          departmentId: 'dept-gen-med',
          appointmentDate: dateOnly(today),
          slotStart: new Date(Date.now() - 5 * 60 * 1000),
          timeSlot: '00:00',
          tokenNumber: 900,
          reason: 'Fever x 3 days',
        },
      });
      apptId = appt.id;
    });

    it('desk checks the patient in, which opens an OPD encounter', async () => {
      const res = await request(app).post(`/api/v1/appointments/${apptId}/check-in`).set(auth(deskToken));
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('CHECKED_IN');
      encounterId = res.body.data.encounterId;
      expect(encounterId).toBeTruthy();
      const again = await request(app).post(`/api/v1/appointments/${apptId}/check-in`).set(auth(deskToken));
      expect(again.status).toBe(409);
    });

    it('queue shows the patient waiting', async () => {
      const res = await request(app).get('/api/v1/appointments/queue?doctorId=doc-sharma').set(auth(doctorToken));
      expect(res.status).toBe(200);
      expect(res.body.data.counts.waiting).toBeGreaterThanOrEqual(1);
    });

    it('nurse records vitals; BMI is calculated', async () => {
      const res = await request(app)
        .post(`/api/v1/opd/encounters/${encounterId}/vitals`)
        .set(auth(nurseToken))
        .send({ heartRate: 96, bloodPressureSystolic: 130, bloodPressureDiastolic: 84, temperature: 38.6, spo2: 97, heightCm: 160, weightKg: 64 });
      expect(res.status).toBe(201);
      expect(res.body.data.vitals[0].bmi).toBe(25);
    });

    it('nurse cannot prescribe or diagnose', async () => {
      const rx = await request(app)
        .post(`/api/v1/opd/encounters/${encounterId}/prescriptions`)
        .set(auth(nurseToken))
        .send({ items: [{ medicineName: 'Paracetamol', dosage: '500 mg', frequency: '1-1-1', durationDays: 3 }] });
      expect(rx.status).toBe(403);
    });

    it('doctor starts the consultation', async () => {
      const res = await request(app).post(`/api/v1/opd/appointments/${apptId}/start`).set(auth(doctorToken));
      expect(res.status).toBe(200);
      expect(res.body.data.encounter.status).toBe('IN_PROGRESS');
      expect(res.body.data.patient.allergies[0].allergen).toBe('Penicillin');
    });

    it('doctor writes notes and a diagnosis', async () => {
      const note = await request(app)
        .put(`/api/v1/opd/encounters/${encounterId}/note`)
        .set(auth(doctorToken))
        .send({ chiefComplaint: 'Fever x 3 days', history: 'No travel', examination: 'Chest clear', plan: 'Symptomatic' });
      expect(note.status).toBe(200);
      expect(note.body.data.note.chiefComplaint).toBe('Fever x 3 days');
      expect(note.body.data.note.history).toBe('No travel');

      const dx = await request(app).post(`/api/v1/opd/encounters/${encounterId}/diagnoses`).set(auth(doctorToken)).send({ icd10Code: 'r50.9', name: 'Fever, unspecified' });
      expect(dx.status).toBe(201);
      expect(dx.body.data.diagnoses[0].icd10Code).toBe('R50.9');
    });

    it('allergy check blocks a matching medicine', async () => {
      const res = await request(app)
        .post(`/api/v1/opd/encounters/${encounterId}/prescriptions`)
        .set(auth(doctorToken))
        .send({ items: [{ medicineName: 'Penicillin V 250 mg', dosage: '250 mg', frequency: '1-0-1', durationDays: 5 }] });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/allergy/i);
    });

    it('doctor prescribes', async () => {
      const res = await request(app)
        .post(`/api/v1/opd/encounters/${encounterId}/prescriptions`)
        .set(auth(doctorToken))
        .send({ items: [{ medicineName: 'Paracetamol', dosage: '500 mg', frequency: '1-1-1', durationDays: 3, instructions: 'After food' }], notes: 'Plenty of fluids' });
      expect(res.status).toBe(201);
      expect(res.body.data.prescriptions[0].prescriptionNumber).toMatch(/^RX-\d{4}-\d{6}$/);
    });

    it('completes the consultation; appointment and encounter close', async () => {
      const res = await request(app)
        .post(`/api/v1/opd/encounters/${encounterId}/complete`)
        .set(auth(doctorToken))
        .send({ advice: 'Rest, fluids', followUpDate: nextOpdDate(7) });
      expect(res.status).toBe(200);
      expect(res.body.data.encounter.status).toBe('COMPLETED');
      expect(res.body.data.appointment.status).toBe('COMPLETED');

      const edit = await request(app).post(`/api/v1/opd/encounters/${encounterId}/diagnoses`).set(auth(doctorToken)).send({ icd10Code: 'J06.9', name: 'URTI' });
      expect(edit.status).toBe(409);
    });

    it('the visit appears in the Patient 360 timeline for staff', async () => {
      const res = await request(app).get(`/api/v1/patients/${patientId}/360`).set(auth(doctorToken));
      expect(res.status).toBe(200);
      expect(res.body.data.encountersSummary.totalEncounters).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Patient app: OTP sign-in, booking, records, account deletion', () => {
    const existingPhone = '+919415011111'; // Kamla Devi's number from the desk registration
    const newPhone = '9876501234';
    let patientToken = '';
    let newPatientToken = '';

    it('existing hospital patient: OTP then link by date of birth', async () => {
      const req1 = await request(app).post('/api/v1/auth/patient/otp/request').send({ phone: existingPhone });
      expect(req1.status).toBe(200);
      expect(req1.body.data.sentTo).toBe('+91******1111');

      const wrong = await request(app).post('/api/v1/auth/patient/otp/verify').send({ phone: existingPhone, code: '000000' === lastOtp(existingPhone) ? '111111' : '000000' });
      expect(wrong.status).toBe(401);

      const ok = await request(app).post('/api/v1/auth/patient/otp/verify').send({ phone: existingPhone, code: lastOtp(existingPhone) });
      expect(ok.status).toBe(200);
      expect(ok.body.data.status).toBe('REGISTRATION_REQUIRED');
      const record = ok.body.data.existingRecords.find((r: any) => r.patientId === patientId);
      expect(record.name).toBe('Kamla D.');

      const badDob = await request(app).post('/api/v1/auth/patient/link').send({ registrationToken: ok.body.data.registrationToken, patientId, dateOfBirth: '1970-01-01' });
      expect(badDob.status).toBe(401);

      const link = await request(app).post('/api/v1/auth/patient/link').send({ registrationToken: ok.body.data.registrationToken, patientId, dateOfBirth: '1968-03-15' });
      expect(link.status).toBe(200);
      patientToken = link.body.data.tokens.accessToken;
      expect(link.body.data.user.patientId).toBe(patientId);
    });

    it('a used code cannot be reused', async () => {
      const res = await request(app).post('/api/v1/auth/patient/otp/verify').send({ phone: existingPhone, code: lastOtp(existingPhone) });
      expect(res.status).toBe(401);
    });

    it('patient sees own profile, visits and prescriptions', async () => {
      const profile = await request(app).get('/api/v1/me/profile').set(auth(patientToken));
      expect(profile.status).toBe(200);
      expect(profile.body.data.fullName).toBe('Kamla Devi');

      const visits = await request(app).get('/api/v1/me/visits').set(auth(patientToken));
      expect(visits.body.data.length).toBeGreaterThanOrEqual(1);
      const completed = visits.body.data.find((v: any) => v.status === 'COMPLETED');

      const detail = await request(app).get(`/api/v1/me/visits/${completed.id}`).set(auth(patientToken));
      expect(detail.status).toBe(200);
      expect(detail.body.data.diagnoses[0].name).toBe('Fever, unspecified');
      expect(detail.body.data.advice).toBe('Rest, fluids');
      expect(detail.body.data).not.toHaveProperty('note'); // internal notes are not exposed

      const rx = await request(app).get('/api/v1/me/prescriptions').set(auth(patientToken));
      expect(rx.body.data[0].items[0].medicineName).toBe('Paracetamol');
    });

    it('new patient: OTP then self-registration creates a UHID', async () => {
      await request(app).post('/api/v1/auth/patient/otp/request').send({ phone: newPhone });
      const v = await request(app).post('/api/v1/auth/patient/otp/verify').send({ phone: newPhone, code: lastOtp('+919876501234') });
      expect(v.body.data.status).toBe('REGISTRATION_REQUIRED');
      expect(v.body.data.existingRecords).toEqual([]);

      const noConsent = await request(app)
        .post('/api/v1/auth/patient/register')
        .send({ registrationToken: v.body.data.registrationToken, firstName: 'Anil', lastName: 'Kumar', gender: 'MALE', dateOfBirth: '1995-06-01' });
      expect(noConsent.status).toBe(400);

      const reg = await request(app)
        .post('/api/v1/auth/patient/register')
        .send({ registrationToken: v.body.data.registrationToken, firstName: 'Anil', lastName: 'Kumar', gender: 'MALE', dateOfBirth: '1995-06-01', consentToDataProcessing: true });
      expect(reg.status).toBe(201);
      newPatientToken = reg.body.data.tokens.accessToken;

      const profile = await request(app).get('/api/v1/me/profile').set(auth(newPatientToken));
      expect(profile.body.data.uhid).toMatch(/^UPUMS-\d{4}-\d{6}$/);
    });

    it('returning patient signs straight in with OTP', async () => {
      await new Promise((r) => setTimeout(r, 10));
      await prisma.otpChallenge.updateMany({ where: { phone: '+919876501234' }, data: { createdAt: new Date(Date.now() - 60_000) } });
      await request(app).post('/api/v1/auth/patient/otp/request').send({ phone: newPhone });
      const v = await request(app).post('/api/v1/auth/patient/otp/verify').send({ phone: newPhone, code: lastOtp('+919876501234') });
      expect(v.body.data.status).toBe('SIGNED_IN');
      expect(v.body.data.session.tokens.accessToken).toBeTruthy();
    });

    it('resend is throttled', async () => {
      const r = await request(app).post('/api/v1/auth/patient/otp/request').send({ phone: newPhone });
      expect(r.status).toBe(429);
    });

    it('patient books, sees the queue position, and cancels in the app', async () => {
      const doctors = await request(app).get('/api/v1/me/doctors').set(auth(newPatientToken));
      expect(doctors.body.data.length).toBeGreaterThan(0);

      const d = nextOpdDate(2);
      const avail = await request(app).get(`/api/v1/me/availability?doctorId=doc-gupta&date=${d}`).set(auth(newPatientToken));
      const slot = avail.body.data.slots.find((s: any) => s.available);

      const book = await request(app).post('/api/v1/me/appointments').set(auth(newPatientToken)).send({ doctorId: 'doc-gupta', date: d, time: slot.time, reason: 'Hernia review' });
      expect(book.status).toBe(201);
      expect(book.body.data.source).toBe('APP');

      const upcoming = await request(app).get('/api/v1/me/appointments').set(auth(newPatientToken));
      expect(upcoming.body.data.map((a: any) => a.id)).toContain(book.body.data.id);

      const q = await request(app).get(`/api/v1/me/appointments/${book.body.data.id}/queue`).set(auth(newPatientToken));
      expect(q.status).toBe(200);
      expect(q.body.data.yourToken).toBe(book.body.data.tokenNumber);

      const cancel = await request(app).post(`/api/v1/me/appointments/${book.body.data.id}/cancel`).set(auth(newPatientToken)).send({ reason: 'Feeling better' });
      expect(cancel.status).toBe(200);
      expect(cancel.body.data.status).toBe('CANCELLED');
    });

    it("patient cannot see or cancel another patient's appointment", async () => {
      const others = await prisma.appointment.findFirst({ where: { patientId, status: 'SCHEDULED' } });
      const view = await request(app).get(`/api/v1/me/appointments/${others!.id}`).set(auth(newPatientToken));
      expect(view.status).toBe(404);
      const cancel = await request(app).post(`/api/v1/me/appointments/${others!.id}/cancel`).set(auth(newPatientToken)).send({ reason: 'not mine' });
      expect(cancel.status).toBe(404);
      const visit = await prisma.encounter.findFirst({ where: { patientId } });
      const v = await request(app).get(`/api/v1/me/visits/${visit!.id}`).set(auth(newPatientToken));
      expect(v.status).toBe(404);
    });

    it('patients cannot use staff endpoints, and staff cannot use /me', async () => {
      expect((await request(app).get('/api/v1/appointments').set(auth(newPatientToken))).status).toBe(403);
      expect((await request(app).get('/api/v1/me/profile').set(auth(deskToken))).status).toBe(403);
    });

    it('account deletion removes the login but keeps the medical record', async () => {
      const bad = await request(app).delete('/api/v1/me/account').set(auth(newPatientToken)).send({ confirm: 'yes' });
      expect(bad.status).toBe(400);
      const profile = await request(app).get('/api/v1/me/profile').set(auth(newPatientToken));
      const del = await request(app).delete('/api/v1/me/account').set(auth(newPatientToken)).send({ confirm: 'DELETE' });
      expect(del.status).toBe(200);
      expect(del.body.data.medicalRecordRetained).toBe(true);

      expect((await request(app).get('/api/v1/me/profile').set(auth(newPatientToken))).status).toBe(401);
      expect(await prisma.patient.count({ where: { id: profile.body.data.id } })).toBe(1);
    });
  });
});
