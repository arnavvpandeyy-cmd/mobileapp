import { prisma, Prisma, runAsSystem } from '@chikitsaalye/database';
import { SYSTEM_ROLES } from '@chikitsaalye/auth';
import type { AuthContext } from '@chikitsaalye/types';
import type { CreateHospitalInput, UpdateHospitalInput } from '@chikitsaalye/validation';
import { ConflictError, ForbiddenError, NotFoundError } from '../../middleware/errors.js';
import { auditService } from '../../services/audit.service.js';
import { encryptSecret, invalidateHospitalSettings, refreshAbdmDirectory } from '../../services/hospital-settings.js';

/**
 * Hospitals on the platform (Admin > Hospitals). Adding a hospital is a row here, not a new server.
 * Super admins manage every hospital; a hospital admin manages the hospital they are working in.
 * Payment and SMS secrets are write-only: stored encrypted, reported only as "set" or "not set".
 */

type Row = Prisma.HospitalOrganizationGetPayload<object>;

const isSuper = (auth: AuthContext) => auth.roles.includes(SYSTEM_ROLES.SUPER_ADMIN);

function assertCanManage(auth: AuthContext, hospitalId: string) {
  if (isSuper(auth)) return;
  if (auth.roles.includes(SYSTEM_ROLES.HOSPITAL_ADMIN) && auth.hospitalId === hospitalId) return;
  throw new ForbiddenError('You can only manage the hospital you are working in');
}

export function toHospitalDto(h: Row) {
  return {
    id: h.id,
    code: h.code,
    name: h.name,
    shortName: h.shortName,
    legalName: h.legalName,
    address: h.address,
    city: h.city,
    district: h.district,
    state: h.state,
    pincode: h.pincode,
    phone: h.phone,
    email: h.email,
    website: h.website,
    logoUrl: h.logoUrl,
    isActive: h.isActive,
    uhidPrefix: h.uhidPrefix,
    abdmHipId: h.abdmHipId,
    abdmHipName: h.abdmHipName,
    abdmHiuId: h.abdmHiuId,
    abdmHfrId: h.abdmHfrId,
    abdmLockerId: h.abdmLockerId,
    paymentProvider: h.paymentProvider,
    razorpayKeyId: h.razorpayKeyId,
    smsProvider: h.smsProvider,
    smsSenderId: h.smsSenderId,
    // Secrets are never returned.
    secrets: {
      razorpayKeySecret: Boolean(h.razorpayKeySecretEnc),
      razorpayWebhookSecret: Boolean(h.razorpayWebhookSecretEnc),
      smsAuthKey: Boolean(h.smsAuthKeyEnc),
    },
    createdAt: h.createdAt.toISOString(),
    updatedAt: h.updatedAt.toISOString(),
  };
}

const blankToNull = (v: string | null | undefined) => (v === undefined ? undefined : v === null || v.trim() === '' ? null : v.trim());

/** Maps the API input to columns: plain fields as given, secrets encrypted, "" clears. */
function toColumns(input: UpdateHospitalInput): Prisma.HospitalOrganizationUpdateInput {
  const { razorpayKeySecret, razorpayWebhookSecret, smsAuthKey, ...plain } = input;
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(plain)) {
    if (v === undefined) continue;
    data[k] = typeof v === 'string' || v === null ? blankToNull(v as string | null) : v;
  }
  if (data.name === null) delete data.name;
  const seal = (v: string | undefined) => (v === undefined ? undefined : v.trim() === '' ? null : encryptSecret(v.trim()));
  if (razorpayKeySecret !== undefined) data.razorpayKeySecretEnc = seal(razorpayKeySecret);
  if (razorpayWebhookSecret !== undefined) data.razorpayWebhookSecretEnc = seal(razorpayWebhookSecret);
  if (smsAuthKey !== undefined) data.smsAuthKeyEnc = seal(smsAuthKey);
  return data as Prisma.HospitalOrganizationUpdateInput;
}

function uniqueClash(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    const target = String((err.meta as { target?: unknown })?.target ?? 'value');
    throw new ConflictError(`Another hospital already uses this ${target.replace(/[[\]"]/g, '')}`);
  }
  throw err;
}

function audit(auth: AuthContext, action: string, hospitalId: string, metadata: Record<string, unknown>) {
  return auditService.logEvent({
    actor: { id: auth.userId, type: 'USER' },
    action,
    resource: 'HospitalOrganization',
    resourceId: hospitalId,
    requestId: auth.requestId,
    metadata,
  });
}

/** Field names only: secret values never reach the audit log. */
const changedFields = (input: object) => Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined);

async function afterChange(id: string) {
  invalidateHospitalSettings(id);
  await refreshAbdmDirectory();
}

export const hospitalsService = {
  async list(auth: AuthContext) {
    const rows = await runAsSystem(() =>
      prisma.hospitalOrganization.findMany({ where: isSuper(auth) ? {} : { id: auth.hospitalId }, orderBy: { name: 'asc' } })
    );
    return rows.map(toHospitalDto);
  },

  async get(auth: AuthContext, id: string) {
    assertCanManage(auth, id);
    const h = await runAsSystem(() => prisma.hospitalOrganization.findUnique({ where: { id } }));
    if (!h) throw new NotFoundError('Hospital not found');
    return toHospitalDto(h);
  },

  async create(auth: AuthContext, input: CreateHospitalInput) {
    if (!isSuper(auth)) throw new ForbiddenError('Only a super admin can add a hospital');
    const { code, ...rest } = input;
    const taken = await runAsSystem(() => prisma.hospitalOrganization.findFirst({ where: { OR: [{ id: code }, { code }] }, select: { id: true } }));
    if (taken) throw new ConflictError('A hospital with this code already exists');
    const created = await runAsSystem(() =>
      prisma.hospitalOrganization
        .create({ data: { ...(toColumns(rest) as Prisma.HospitalOrganizationCreateInput), id: code, code, name: input.name, uhidPrefix: input.uhidPrefix ?? code.replace(/[^A-Z0-9]/g, '').slice(0, 8) } })
        .catch(uniqueClash)
    );
    // The creator can work in it straight away (switch hospital), e.g. to set up departments.
    await runAsSystem(() => prisma.userHospital.upsert({ where: { userId_hospitalId: { userId: auth.userId, hospitalId: created.id } }, update: {}, create: { userId: auth.userId, hospitalId: created.id } }));
    await afterChange(created.id);
    await audit(auth, 'HOSPITAL_CREATED', created.id, { code, fields: changedFields(input) });
    return toHospitalDto(created);
  },

  async update(auth: AuthContext, id: string, input: UpdateHospitalInput) {
    assertCanManage(auth, id);
    if (input.isActive === false && !isSuper(auth)) throw new ForbiddenError('Only a super admin can deactivate a hospital');
    const updated = await runAsSystem(() => prisma.hospitalOrganization.update({ where: { id }, data: toColumns(input) }).catch((e) => {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') throw new NotFoundError('Hospital not found');
      return uniqueClash(e);
    }));
    await afterChange(id);
    await audit(auth, 'HOSPITAL_UPDATED', id, { fields: changedFields(input) });
    return toHospitalDto(updated);
  },

  async members(auth: AuthContext, id: string) {
    assertCanManage(auth, id);
    const rows = await runAsSystem(() =>
      prisma.userHospital.findMany({
        where: { hospitalId: id },
        include: { user: { select: { id: true, username: true, fullName: true, designation: true, department: true, status: true, userRoles: { select: { role: { select: { code: true } } } } } } },
        orderBy: { createdAt: 'asc' },
      })
    );
    return rows.map((r) => ({
      userId: r.userId,
      username: r.user.username,
      fullName: r.user.fullName,
      designation: r.user.designation,
      department: r.user.department,
      status: r.user.status,
      roles: r.user.userRoles.map((u) => u.role.code),
      isDefault: r.isDefault,
      since: r.createdAt.toISOString(),
    }));
  },

  /** Gives a staff member access to this hospital (a doctor working at two hospitals has two rows). */
  async addMember(auth: AuthContext, id: string, input: { userId: string; isDefault?: boolean }) {
    assertCanManage(auth, id);
    const user = await prisma.user.findUnique({ where: { id: input.userId }, select: { id: true, organizationId: true, userRoles: { select: { role: { select: { code: true } } } } } });
    if (!user) throw new NotFoundError('User not found');
    if (user.userRoles.every((r) => r.role.code === SYSTEM_ROLES.PATIENT)) throw new ConflictError('Patient app accounts are not hospital staff');
    await runAsSystem(async () => {
      await prisma.$transaction(async (tx) => {
        // A user with no membership rows works at their home hospital implicitly. Their first explicit
        // membership elsewhere must not take that away, so the home hospital becomes a row too (and stays default).
        if (user.organizationId && user.organizationId !== id && (await tx.userHospital.count({ where: { userId: input.userId } })) === 0) {
          await tx.userHospital.create({ data: { userId: input.userId, hospitalId: user.organizationId, isDefault: !input.isDefault } });
        }
        if (input.isDefault) await tx.userHospital.updateMany({ where: { userId: input.userId }, data: { isDefault: false } });
        await tx.userHospital.upsert({
          where: { userId_hospitalId: { userId: input.userId, hospitalId: id } },
          update: input.isDefault !== undefined ? { isDefault: input.isDefault } : {},
          create: { userId: input.userId, hospitalId: id, isDefault: Boolean(input.isDefault) },
        });
      });
    });
    await audit(auth, 'HOSPITAL_MEMBER_ADDED', id, { userId: input.userId, isDefault: Boolean(input.isDefault) });
    return this.members(auth, id);
  },

  /** Removes access. Their open sessions in this hospital stop working on the next request. */
  async removeMember(auth: AuthContext, id: string, userId: string) {
    assertCanManage(auth, id);
    if (userId === auth.userId && !isSuper(auth)) throw new ForbiddenError('You cannot remove your own access');
    const out = await runAsSystem(() => prisma.userHospital.deleteMany({ where: { userId, hospitalId: id } }));
    if (!out.count) throw new NotFoundError('This user is not a member of the hospital');
    await audit(auth, 'HOSPITAL_MEMBER_REMOVED', id, { userId });
    return { removed: true };
  },
};
