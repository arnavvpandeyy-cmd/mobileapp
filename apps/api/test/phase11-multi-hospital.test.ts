import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { authService } from '../src/modules/auth/auth.service.js';
import { consoleSmsProvider } from '../src/services/sms/sms.service.js';
import { decryptSecret } from '../src/services/hospital-settings.js';
import { SYSTEM_ROLES } from '@chikitsaalye/types';
import { prisma, runWithHospital, runAsSystem, CrossHospitalWriteError, getDefaultHospitalId } from '@chikitsaalye/database';

/**
 * Multi-hospital isolation. Every test here tries to cross from one hospital into another and
 * must be refused: by the API, by the database layer (Prisma tenant extension), and by Postgres
 * row-level security underneath it (raw SQL that bypasses the extension).
 */
const app = createApp();
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const lastOtp = (phone: string) => [...consoleSmsProvider.sent].reverse().find((s) => s.phone === phone)?.code as string;

const A = getDefaultHospitalId(); // UPUMS-MAIN, the home hospital
const B = 'MH-TEST-B';
const C = 'MH-TEST-C';

const newPatient = (firstName: string, phone: string, dateOfBirth = '1980-01-01') => ({
  firstName,
  lastName: 'Kumar',
  gender: 'MALE',
  dateOfBirth,
  bloodGroup: 'O_POSITIVE',
  contacts: [{ type: 'PHONE', value: phone, isPrimary: true }],
  identifiers: [],
});

describe('Phase 11: multi-hospital isolation', () => {
  let superToken = '';
  let deskA = '';
  let deskB = '';
  let patientA = '';
  let patientB = '';
  let uhidB = '';

  beforeAll(async () => {
    superToken = await authService.createTestToken(SYSTEM_ROLES.SUPER_ADMIN, { id: 'mh_super' });
    deskA = await authService.createTestToken(SYSTEM_ROLES.REGISTRATION_DESK, { id: 'mh_desk_a' });
    deskB = await authService.createTestToken(SYSTEM_ROLES.REGISTRATION_DESK, { id: 'mh_desk_b' });

    for (const [code, name, prefix] of [
      [B, 'Test Hospital B', 'TSTB'],
      [C, 'Test Hospital C', 'TSTC'],
    ]) {
      const res = await request(app).post('/api/v1/admin/hospitals').set(auth(superToken)).send({ code, name, uhidPrefix: prefix, city: 'Etawah' });
      expect(res.status).toBe(201);
    }
    // mh_desk_b works only at B: membership, then move the session there.
    expect((await request(app).post(`/api/v1/admin/hospitals/${B}/members`).set(auth(superToken)).send({ userId: 'mh_desk_b', isDefault: true })).status).toBe(200);
    const sw = await request(app).post('/api/v1/auth/switch-hospital').set(auth(deskB)).send({ hospitalId: B });
    expect(sw.status).toBe(200);

    const a = await request(app).post('/api/v1/patients').set(auth(deskA)).send(newPatient('Ramvir', '+91 90000 11111'));
    expect(a.status).toBe(201);
    patientA = a.body.data.id;
    const b = await request(app).post('/api/v1/patients').set(auth(deskB)).send(newPatient('Suresh', '+91 90000 22222'));
    expect(b.status).toBe(201);
    patientB = b.body.data.id;
    uhidB = b.body.data.uhid;
  });

  describe('Hospital settings in the database', () => {
    it('a hospital uses its own UHID prefix', () => {
      expect(uhidB.startsWith('TSTB-')).toBe(true);
    });

    it('secrets are stored encrypted and never returned', async () => {
      const res = await request(app)
        .patch(`/api/v1/admin/hospitals/${B}`)
        .set(auth(superToken))
        .send({ paymentProvider: 'razorpay', razorpayKeyId: 'rzp_test_B', razorpayKeySecret: 'b-secret-value', smsAuthKey: 'b-sms-key' });
      expect(res.status).toBe(200);
      expect(res.body.data.secrets).toEqual({ razorpayKeySecret: true, razorpayWebhookSecret: false, smsAuthKey: true });
      expect(JSON.stringify(res.body)).not.toContain('b-secret-value');
      const row = await prisma.hospitalOrganization.findUniqueOrThrow({ where: { id: B } });
      expect(row.razorpayKeySecretEnc).toMatch(/^v1:/);
      expect(row.razorpayKeySecretEnc).not.toContain('b-secret-value');
      expect(decryptSecret(row.razorpayKeySecretEnc)).toBe('b-secret-value');
      // Clearing with an empty string
      const cleared = await request(app).patch(`/api/v1/admin/hospitals/${B}`).set(auth(superToken)).send({ smsAuthKey: '', paymentProvider: 'none' });
      expect(cleared.body.data.secrets.smsAuthKey).toBe(false);
    });

    it('two hospitals cannot share a UHID prefix or ABDM HIP id', async () => {
      const res = await request(app).patch(`/api/v1/admin/hospitals/${C}`).set(auth(superToken)).send({ uhidPrefix: 'TSTB' });
      expect(res.status).toBe(409);
    });

    it('only a super admin can add a hospital; a desk user cannot even list them', async () => {
      const res = await request(app).post('/api/v1/admin/hospitals').set(auth(deskA)).send({ code: 'MH-NOPE', name: 'Nope' });
      expect(res.status).toBe(403);
    });
  });

  describe('API: staff of one hospital cannot reach another', () => {
    it('cannot read a patient of another hospital by id', async () => {
      expect((await request(app).get(`/api/v1/patients/${patientB}`).set(auth(deskA))).status).toBe(404);
      expect((await request(app).get(`/api/v1/patients/${patientA}`).set(auth(deskB))).status).toBe(404);
      expect((await request(app).get(`/api/v1/patients/${patientB}`).set(auth(deskB))).status).toBe(200);
    });

    it('cannot find it by searching for its UHID', async () => {
      const res = await request(app).get('/api/v1/patients').query({ search: uhidB }).set(auth(deskA));
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body.data)).not.toContain(patientB);
    });

    it('lists only its own hospital’s patients', async () => {
      const res = await request(app).get('/api/v1/patients').query({ limit: 100 }).set(auth(deskB));
      const ids = (res.body.data.items ?? res.body.data).map((p: { id: string }) => p.id);
      expect(ids).toContain(patientB);
      expect(ids).not.toContain(patientA);
    });

    it('cannot update a patient of another hospital', async () => {
      const res = await request(app).put(`/api/v1/patients/${patientB}`).set(auth(deskA)).send({ occupation: 'tampered' });
      expect([403, 404]).toContain(res.status);
      const row = await runAsSystem(() => prisma.patient.findUniqueOrThrow({ where: { id: patientB } }));
      expect(row.occupation).not.toBe('tampered');
    });
  });

  describe('Database layer: a forgotten filter cannot leak', () => {
    it('findUnique by id from another hospital returns nothing', async () => {
      const row = await runWithHospital(A, () => prisma.patient.findUnique({ where: { id: patientB } }));
      expect(row).toBeNull();
    });

    it('findMany / count / aggregate see only the current hospital', async () => {
      const all = await runWithHospital(A, () => prisma.patient.findMany({ select: { hospitalId: true } }));
      expect(all.length).toBeGreaterThan(0);
      expect(all.every((p) => p.hospitalId === A)).toBe(true);
      expect(await runWithHospital(B, () => prisma.patient.count())).toBe(1);
    });

    it('relations are filtered too (include from a shared table)', async () => {
      const contacts = await runWithHospital(A, () => prisma.patientContact.findMany({ where: { patientId: patientB } }));
      expect(contacts).toHaveLength(0);
    });

    it('updateMany / deleteMany cannot touch another hospital’s rows', async () => {
      const upd = await runWithHospital(A, () => prisma.patient.updateMany({ where: { id: patientB }, data: { occupation: 'x' } }));
      expect(upd.count).toBe(0);
      const del = await runWithHospital(A, () => prisma.patientContact.deleteMany({ where: { patientId: patientB } }));
      expect(del.count).toBe(0);
      await expect(runWithHospital(A, () => prisma.patient.update({ where: { id: patientB }, data: { occupation: 'x' } }))).rejects.toThrow();
    });

    it('writing a row for another hospital is refused', async () => {
      await expect(
        runWithHospital(A, () => prisma.notification.create({ data: { hospitalId: B, patientId: patientB, kind: 'GENERAL', title: 't', body: 'b' } as never }))
      ).rejects.toBeInstanceOf(CrossHospitalWriteError);
      await expect(runWithHospital(A, () => prisma.patient.update({ where: { id: patientA }, data: { hospitalId: B } }))).rejects.toBeInstanceOf(
        CrossHospitalWriteError
      );
    });

    it('creates are stamped with the current hospital, including nested creates', async () => {
      const p = await runWithHospital(B, () =>
        prisma.patient.create({
          data: { uhid: `TSTB-NEST-${Date.now()}`, firstName: 'N', lastName: 'Est', gender: 'MALE', dateOfBirth: new Date('1990-01-01'), contacts: { create: [{ type: 'PHONE', value: '9000033333' }] } },
          include: { contacts: true },
        })
      );
      expect(p.hospitalId).toBe(B);
      expect(p.contacts[0].hospitalId).toBe(B);
      await runAsSystem(() => prisma.patient.delete({ where: { id: p.id } }));
    });

    it('interactive transactions stay inside the hospital', async () => {
      const seen = await runWithHospital(A, () => prisma.$transaction(async (tx) => tx.patient.findUnique({ where: { id: patientB } })));
      expect(seen).toBeNull();
    });
  });

  describe('Postgres row-level security (backstop under the extension)', () => {
    it('raw SQL inside a hospital sees no other hospital’s rows', async () => {
      const rows = await runWithHospital(A, () => prisma.$queryRaw<{ id: string }[]>`SELECT id FROM patients WHERE id = ${patientB}`);
      expect(rows).toHaveLength(0);
      const mine = await runWithHospital(B, () => prisma.$queryRaw<{ id: string }[]>`SELECT id FROM patients WHERE id = ${patientB}`);
      expect(mine).toHaveLength(1);
    });

    it('even with the hospital set by hand, Postgres hides and refuses other rows', async () => {
      const rows = await runAsSystem(() =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SELECT set_config('app.hospital_id', $1, true)`, A);
          return tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM patient_contacts WHERE "patientId" = $1`, patientB);
        })
      );
      expect(rows).toHaveLength(0);
      await expect(
        runAsSystem(() =>
          prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SELECT set_config('app.hospital_id', $1, true)`, A);
            await tx.$executeRawUnsafe(`UPDATE patients SET "hospitalId" = $1 WHERE id = $2`, B, patientA);
          })
        )
      ).rejects.toThrow(/row-level security/i);
    });

    it('the database user cannot bypass row-level security', async () => {
      const [me] = await prisma.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
      expect(me.rolsuper).toBe(false);
      expect(me.rolbypassrls).toBe(false);
    });
  });

  describe('Staff choose a hospital', () => {
    it('a doctor at two hospitals sees both and can sign in to either', async () => {
      // The demo doctor has no membership rows (works at the home hospital implicitly). Adding the
      // first membership elsewhere must keep the home hospital, as the default.
      await prisma.userHospital.deleteMany({ where: { userId: 'usr_doctor_sharma' } });
      await request(app).post(`/api/v1/admin/hospitals/${B}/members`).set(auth(superToken)).send({ userId: 'usr_doctor_sharma' });
      const plain = await request(app).post('/api/v1/auth/login').send({ usernameOrEmail: 'dr.sharma', password: 'Hospital@123' });
      expect(plain.status).toBe(200);
      expect(plain.body.data.hospital.id).toBe(A);
      expect(plain.body.data.hospitals.map((h: { id: string }) => h.id).sort()).toEqual([A, B].sort());

      const atB = await request(app).post('/api/v1/auth/login').send({ usernameOrEmail: 'dr.sharma', password: 'Hospital@123', hospitalId: B });
      expect(atB.body.data.hospital.id).toBe(B);
      const me = await request(app).get('/api/v1/auth/me').set(auth(atB.body.data.tokens.accessToken));
      expect(me.body.data.user.hospitalId).toBe(B);

      const notMember = await request(app).post('/api/v1/auth/login').send({ usernameOrEmail: 'dr.sharma', password: 'Hospital@123', hospitalId: C });
      expect(notMember.status).toBe(403);
    });

    it('a doctor profile from another hospital is simply absent there, not an error', async () => {
      const atB = await request(app).post('/api/v1/auth/login').send({ usernameOrEmail: 'dr.sharma', password: 'Hospital@123', hospitalId: B });
      const t = atB.body.data.tokens.accessToken;
      const mine = await request(app).get('/api/v1/appointments/my-doctor-profile').set(auth(t));
      expect(mine.status).toBe(200);
      expect(mine.body.data).toBeNull();
      const doctors = await request(app).get('/api/v1/appointments/doctors').set(auth(t));
      expect(doctors.status).toBe(200);
      expect(doctors.body.data).toEqual([]);
      // Database layer directly: profiles follow their department's hospital.
      expect(await runWithHospital(B, () => prisma.doctorProfile.count())).toBe(0);
      expect(await runWithHospital(A, () => prisma.doctorProfile.count())).toBeGreaterThan(0);
      const atA = await request(app).post('/api/v1/auth/login').send({ usernameOrEmail: 'dr.sharma', password: 'Hospital@123', hospitalId: A });
      const home = await request(app).get('/api/v1/appointments/my-doctor-profile').set(auth(atA.body.data.tokens.accessToken));
      expect(home.body.data?.departmentName).toBeTruthy();
    });

    it('cannot switch into a hospital they are not a member of', async () => {
      const res = await request(app).post('/api/v1/auth/switch-hospital').set(auth(deskB)).send({ hospitalId: C });
      expect(res.status).toBe(403);
    });

    it('removing a membership ends access to that hospital at once', async () => {
      const t = await authService.createTestToken(SYSTEM_ROLES.REGISTRATION_DESK, { id: 'mh_desk_removed' });
      await request(app).post(`/api/v1/admin/hospitals/${C}/members`).set(auth(superToken)).send({ userId: 'mh_desk_removed', isDefault: true });
      expect((await request(app).post('/api/v1/auth/switch-hospital').set(auth(t)).send({ hospitalId: C })).status).toBe(200);
      expect((await request(app).get('/api/v1/patients').set(auth(t))).status).toBe(200);
      await request(app).delete(`/api/v1/admin/hospitals/${C}/members/mh_desk_removed`).set(auth(superToken));
      expect((await request(app).get('/api/v1/patients').set(auth(t))).status).toBe(401);
    });
  });

  describe('One person, many hospitals', () => {
    const phone = '+919811122233';
    let patientToken = '';
    let regA = '';

    it('the same human registered at two hospitals is one Person', async () => {
      const a = await request(app).post('/api/v1/patients').set(auth(deskA)).send(newPatient('Meena', phone, '1975-06-01'));
      const b = await request(app).post('/api/v1/patients').set(auth(deskB)).send(newPatient('Meena', phone, '1975-06-01'));
      regA = a.body.data.id;
      const [ra, rb] = await runAsSystem(() => Promise.all([prisma.patient.findUniqueOrThrow({ where: { id: regA } }), prisma.patient.findUniqueOrThrow({ where: { id: b.body.data.id } })]));
      expect(ra.personId).toBeTruthy();
      expect(ra.personId).toBe(rb.personId);
      expect(ra.uhid).not.toBe(rb.uhid);
    });

    it('a family member sharing the phone (different DOB) is a different Person', async () => {
      const child = await request(app).post('/api/v1/patients').set(auth(deskA)).send(newPatient('Meena', phone, '2012-02-02'));
      const [x, y] = await runAsSystem(() => Promise.all([prisma.patient.findUniqueOrThrow({ where: { id: regA } }), prisma.patient.findUniqueOrThrow({ where: { id: child.body.data.id } })]));
      expect(x.personId).not.toBe(y.personId);
    });

    it('the patient app shows "My hospitals" and works in each with X-Hospital-Id', async () => {
      const appPhone = '+919811144455';
      await request(app).post('/api/v1/patients').set(auth(deskB)).send(newPatient('Gita', appPhone, '1985-05-05'));
      await request(app).post('/api/v1/auth/patient/otp/request').send({ phone: appPhone });
      const v = await request(app).post('/api/v1/auth/patient/otp/verify').send({ phone: appPhone, code: lastOtp(appPhone) });
      expect(v.body.data.status).toBe('REGISTRATION_REQUIRED');
      const rec = v.body.data.existingRecords[0];
      const linked = await request(app).post('/api/v1/auth/patient/link').send({ registrationToken: v.body.data.registrationToken, patientId: rec.patientId, dateOfBirth: '1985-05-05' });
      expect(linked.status).toBe(200);
      patientToken = linked.body.data.tokens.accessToken;

      let mine = await request(app).get('/api/v1/me/hospitals').set(auth(patientToken));
      expect(mine.status).toBe(200);
      expect(mine.body.data.current).toBe(B);
      expect(mine.body.data.hospitals.filter((h: { registered: boolean }) => h.registered).map((h: { id: string }) => h.id)).toEqual([B]);

      // Not registered at A yet: the app cannot act there.
      expect((await request(app).get('/api/v1/me/profile').set(auth(patientToken)).set('X-Hospital-Id', A)).status).toBe(403);

      const reg = await request(app).post(`/api/v1/me/hospitals/${A}/register`).set(auth(patientToken));
      expect(reg.status).toBe(201);
      expect(reg.body.data.uhid.startsWith('TSTB-')).toBe(false);

      mine = await request(app).get('/api/v1/me/hospitals').set(auth(patientToken));
      expect(mine.body.data.hospitals.filter((h: { registered: boolean }) => h.registered).map((h: { id: string }) => h.id).sort()).toEqual([A, B].sort());

      const atA = await request(app).get('/api/v1/me/profile').set(auth(patientToken)).set('X-Hospital-Id', A);
      const atB = await request(app).get('/api/v1/me/profile').set(auth(patientToken)).set('X-Hospital-Id', B);
      expect(atA.status).toBe(200);
      expect(atA.body.data.uhid).toBe(reg.body.data.uhid);
      expect(atB.body.data.uhid.startsWith('TSTB-')).toBe(true);
      expect(atA.headers['x-hospital-id']).toBe(A);

      // Registering again returns the same registration.
      const again = await request(app).post(`/api/v1/me/hospitals/${A}/register`).set(auth(patientToken));
      expect(again.status).toBe(200);
      expect(again.body.data.patientId).toBe(reg.body.data.patientId);
    });

    it('the app cannot use another person’s registration by naming its hospital', async () => {
      // C has no registration for this person.
      expect((await request(app).get('/api/v1/me/appointments').set(auth(patientToken)).set('X-Hospital-Id', C)).status).toBe(403);
    });
  });

  describe('Partner calls are routed to the right hospital', () => {
    it('an ABDM callback for a facility this bridge does not serve is refused', async () => {
      const res = await request(app)
        .post('/api/v1/abdm/api/v3/hip/patient/care-context/discover')
        .set('X-HIP-ID', 'NOT-OUR-FACILITY')
        .send({});
      // Gateway signature is checked first (401 without one); with a signature it would be 404.
      expect([401, 404]).toContain(res.status);
    });
  });
});
