import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  collection,
  query,
  where,
  onSnapshot,
  setDoc,
  updateDoc,
  getDocFromServer,
  serverTimestamp
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
});

export function handleFirestoreError(error, operationType, path) {
  const u = auth.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid || null,
      email: u?.email || null,
      emailVerified: u?.emailVerified ?? null,
      isAnonymous: u?.isAnonymous ?? null,
      tenantId: u?.tenantId || null,
      providerInfo: (u?.providerData || []).map(p => ({
        providerId: p.providerId || null,
        email: p.email || null
      }))
    }
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function getStandaloneUrl() {
  const u = new URL(window.location.href);
  if (u.hostname === '127.0.0.1') u.hostname = 'localhost';
  return u.toString();
}

function serializePlanPayload(stateObj, uid) {
  const weekStart = ['fri', 'sat', 'mon'].includes(stateObj.weekStart) ? stateObj.weekStart : 'fri';
  const cleanFavs = Array.isArray(stateObj.favorites)
    ? [...new Set(stateObj.favorites.filter(x => typeof x === 'string' && x.length <= 100))].slice(0, 100)
    : [];

  const profileJson = JSON.stringify(stateObj.profile || {}).slice(0, 4000);
  const weekJson = JSON.stringify(stateObj.week || []).slice(0, 16000);
  const favoritesJson = JSON.stringify(cleanFavs).slice(0, 8000);
  const checkedShoppingJson = JSON.stringify(stateObj.checkedShopping || {}).slice(0, 12000);
  const customRecipesJson = JSON.stringify(stateObj.customRecipes || []).slice(0, 60000);

  return {
    weekStart,
    profileJson,
    weekJson,
    favoritesJson,
    checkedShoppingJson,
    customRecipesJson,
    updatedBy: uid,
    updatedAt: serverTimestamp()
  };
}

function parsePlanDoc(data) {
  try {
    return {
      weekStart: ['fri', 'sat', 'mon'].includes(data.weekStart) ? data.weekStart : 'fri',
      profile: data.profileJson ? JSON.parse(data.profileJson) : null,
      week: data.weekJson ? JSON.parse(data.weekJson) : null,
      favorites: data.favoritesJson ? JSON.parse(data.favoritesJson) : [],
      checkedShopping: data.checkedShoppingJson ? JSON.parse(data.checkedShoppingJson) : {},
      customRecipes: data.customRecipesJson ? JSON.parse(data.customRecipesJson) : []
    };
  } catch (err) {
    console.error('Failed to parse synced plan doc:', err);
    return null;
  }
}

const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]{2,}$/;

let activeUser = null;
let activePlanId = null;
let activePlanMeta = null; // { ownerId, memberIds, invitedEmails, createdAt }
let pendingInvites = []; // [{ id, ownerId, memberIds, invitedEmails }]
let syncStatus = 'signed_out'; // 'signed_out' | 'connecting' | 'synced' | 'saving' | 'error'
let lastSyncedAt = null;
let authBanner = null; // { message, standaloneUrl? }
let hasLoadedInitialCloudDoc = false;
let signInInFlight = null;

let unsubMemberships = null;
let unsubInvites = null;
let unsubPlan = null;

let callbacks = {
  getState: null,
  onRemoteUpdate: null,
  onStatusChange: null
};

function notifyStatus() {
  if (typeof callbacks.onStatusChange === 'function') {
    callbacks.onStatusChange(getCloudStatus());
  }
}

export function getCloudStatus() {
  return {
    user: activeUser ? {
      uid: activeUser.uid,
      email: activeUser.email || '',
      displayName: activeUser.displayName || activeUser.email || 'Account',
      photoURL: activeUser.photoURL || ''
    } : null,
    planId: activePlanId,
    isOwner: !!(activeUser && (!activePlanMeta || activePlanMeta.ownerId === activeUser.uid)),
    memberIds: activePlanMeta?.memberIds || [],
    invitedEmails: activePlanMeta?.invitedEmails || [],
    pendingInvites: [...pendingInvites],
    status: syncStatus,
    lastSyncedAt,
    authBanner,
    isEmbedded: window.self !== window.top,
    standaloneUrl: getStandaloneUrl()
  };
}

function cleanupListeners() {
  if (unsubMemberships) { unsubMemberships(); unsubMemberships = null; }
  if (unsubInvites) { unsubInvites(); unsubInvites = null; }
  if (unsubPlan) { unsubPlan(); unsubPlan = null; }
}

function subscribeToPlan(planId) {
  if (unsubPlan) { unsubPlan(); unsubPlan = null; }
  activePlanId = planId;
  hasLoadedInitialCloudDoc = false;
  syncStatus = 'connecting';
  notifyStatus();

  const planPath = `mealPlans/${planId}`;
  const planRef = doc(db, 'mealPlans', planId);

  unsubPlan = onSnapshot(
    planRef,
    (snap) => {
      if (snap.exists()) {
        const data = snap.data();
        activePlanMeta = {
          ownerId: data.ownerId,
          memberIds: Array.isArray(data.memberIds) ? data.memberIds : [data.ownerId],
          invitedEmails: Array.isArray(data.invitedEmails) ? data.invitedEmails : [],
          createdAt: data.createdAt || null
        };
        hasLoadedInitialCloudDoc = true;
        syncStatus = 'synced';
        lastSyncedAt = new Date();
        // Skip local echo when this tab just wrote it; apply immediately for remote updates & initial load
        if (!snap.metadata.hasPendingWrites) {
          const parsed = parsePlanDoc(data);
          if (parsed && typeof callbacks.onRemoteUpdate === 'function') {
            callbacks.onRemoteUpdate(parsed, { fromOtherDevice: data.updatedBy !== activeUser?.uid || !snap.metadata.fromCache });
          }
        }
        notifyStatus();
      } else {
        // First time signing in on a brand-new account: seed their cloud plan from current screen state
        activePlanMeta = null;
        if (!hasLoadedInitialCloudDoc && activeUser && planId === activeUser.uid && typeof callbacks.getState === 'function') {
          hasLoadedInitialCloudDoc = true;
          saveCurrentStateToCloud(callbacks.getState(), { allowSignInPrompt: false }).catch(() => {});
        } else {
          syncStatus = 'synced';
          notifyStatus();
        }
      }
    },
    (err) => {
      syncStatus = 'error';
      authBanner = { message: 'Could not sync right now. Check connection and reload.' };
      notifyStatus();
      try {
        handleFirestoreError(err, OperationType.GET, planPath);
      } catch {}
    }
  );
}

export async function signInWithGoogle() {
  // Normalize 127.0.0.1 to localhost before signInWithPopup
  if (window.location.hostname === '127.0.0.1') {
    const standaloneUrl = getStandaloneUrl();
    window.location.replace(standaloneUrl);
    return null;
  }

  if (signInInFlight) return signInInFlight;

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  authBanner = null;
  notifyStatus();

  signInInFlight = signInWithPopup(auth, provider)
    .then(result => {
      authBanner = null;
      notifyStatus();
      return result.user;
    })
    .catch(err => {
      const code = err?.code || '';
      if (
        window.self !== window.top ||
        code === 'auth/popup-blocked' ||
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request' ||
        code === 'auth/unauthorized-domain'
      ) {
        authBanner = {
          message: code === 'auth/unauthorized-domain'
            ? 'Sign-in domain is still propagating (takes ~60s) or needs to open in a browser tab.'
            : 'Pop-up sign-in was blocked or closed. Open Whisk & Whimsy in a browser tab to sign in.',
          standaloneUrl: getStandaloneUrl()
        };
      } else {
        authBanner = {
          message: 'Sign-in could not complete. Please try again.'
        };
      }
      notifyStatus();
      return null;
    })
    .finally(() => {
      signInInFlight = null;
    });

  return signInInFlight;
}

export async function signOutAccount() {
  cleanupListeners();
  activePlanId = null;
  activePlanMeta = null;
  pendingInvites = [];
  hasLoadedInitialCloudDoc = false;
  syncStatus = 'signed_out';
  authBanner = null;
  await signOut(auth);
  notifyStatus();
}

export async function saveCurrentStateToCloud(stateObj, opts = { allowSignInPrompt: true }) {
  let user = auth.currentUser;
  if (!user) {
    if (!opts.allowSignInPrompt) return false;
    user = await signInWithGoogle();
    if (!user) return false;
  }

  const targetPlanId = activePlanId || user.uid;
  const planPath = `mealPlans/${targetPlanId}`;
  const planRef = doc(db, 'mealPlans', targetPlanId);

  syncStatus = 'saving';
  notifyStatus();

  const payload = serializePlanPayload(stateObj, user.uid);

  try {
    if (activePlanMeta) {
      await updateDoc(planRef, payload);
    } else {
      const fullCreateDoc = {
        ownerId: user.uid,
        memberIds: [user.uid],
        invitedEmails: [],
        createdAt: serverTimestamp(),
        ...payload
      };
      await setDoc(planRef, fullCreateDoc);
      activePlanMeta = {
        ownerId: user.uid,
        memberIds: [user.uid],
        invitedEmails: [],
        createdAt: new Date()
      };
    }
    syncStatus = 'synced';
    lastSyncedAt = new Date();
    notifyStatus();
    return true;
  } catch (err) {
    syncStatus = 'error';
    notifyStatus();
    handleFirestoreError(err, activePlanMeta ? OperationType.UPDATE : OperationType.CREATE, planPath);
  }
}

export async function invitePartnerEmail(rawEmail) {
  const user = auth.currentUser;
  if (!user || !activePlanId || !activePlanMeta || activePlanMeta.ownerId !== user.uid) {
    throw new Error('Only the plan owner can invite a partner.');
  }
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 320) {
    throw new Error('Please enter a valid email address.');
  }
  const current = Array.isArray(activePlanMeta.invitedEmails) ? activePlanMeta.invitedEmails : [];
  if (current.includes(email)) return true;
  if (current.length >= 5) throw new Error('You can invite up to 5 household emails.');

  const nextInvited = [...current, email];
  const planPath = `mealPlans/${activePlanId}`;
  try {
    await updateDoc(doc(db, 'mealPlans', activePlanId), {
      invitedEmails: nextInvited,
      updatedBy: user.uid,
      updatedAt: serverTimestamp()
    });
    return true;
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, planPath);
  }
}

export async function removePartnerInvite(emailToRemove) {
  const user = auth.currentUser;
  if (!user || !activePlanId || !activePlanMeta || activePlanMeta.ownerId !== user.uid) return false;
  const current = Array.isArray(activePlanMeta.invitedEmails) ? activePlanMeta.invitedEmails : [];
  const nextInvited = current.filter(e => e !== emailToRemove);
  const planPath = `mealPlans/${activePlanId}`;
  try {
    await updateDoc(doc(db, 'mealPlans', activePlanId), {
      invitedEmails: nextInvited,
      updatedBy: user.uid,
      updatedAt: serverTimestamp()
    });
    return true;
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, planPath);
  }
}

export async function acceptHouseholdInvite(planId) {
  const user = auth.currentUser;
  if (!user) return false;
  const invite = pendingInvites.find(p => p.id === planId);
  if (!invite) return false;

  const existingMembers = Array.isArray(invite.memberIds) ? invite.memberIds : [invite.ownerId];
  if (!existingMembers.includes(user.uid)) {
    const nextMembers = [...existingMembers, user.uid];
    const planPath = `mealPlans/${planId}`;
    try {
      await updateDoc(doc(db, 'mealPlans', planId), {
        memberIds: nextMembers
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, planPath);
    }
  }
  subscribeToPlan(planId);
  return true;
}

export function initCloudSync(opts) {
  callbacks = { ...callbacks, ...opts };

  onAuthStateChanged(auth, (user) => {
    cleanupListeners();
    activeUser = user || null;
    pendingInvites = [];
    activePlanMeta = null;

    if (!user) {
      activePlanId = null;
      hasLoadedInitialCloudDoc = false;
      syncStatus = 'signed_out';
      notifyStatus();
      return;
    }

    syncStatus = 'connecting';
    notifyStatus();

    // Connectivity check on user's own authenticated plan doc
    getDocFromServer(doc(db, 'mealPlans', user.uid)).catch(err => {
      if (String(err?.message || '').toLowerCase().includes('the client is offline')) {
        console.warn('Cloud sync is offline; changes will retry when connection returns.');
      }
    });

    // Listen for any shared household plan this user is already a member of
    const memberQ = query(
      collection(db, 'mealPlans'),
      where('memberIds', 'array-contains', user.uid)
    );
    unsubMemberships = onSnapshot(
      memberQ,
      (snap) => {
        const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        // Prefer a shared household plan (if joined someone else's), else own plan (user.uid)
        const sharedPlan = docs.find(d => d.ownerId !== user.uid);
        const preferredId = sharedPlan ? sharedPlan.id : user.uid;
        if (activePlanId !== preferredId) {
          subscribeToPlan(preferredId);
        }
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'mealPlans');
        } catch {}
      }
    );

    // Listen for pending household invites by verified email (lowercased to match stored invitedEmails)
    if (user.email && user.emailVerified) {
      const inviteQ = query(
        collection(db, 'mealPlans'),
        where('invitedEmails', 'array-contains', user.email.toLowerCase())
      );
      unsubInvites = onSnapshot(
        inviteQ,
        (snap) => {
          pendingInvites = snap.docs
            .map(d => ({ id: d.id, ...d.data() }))
            .filter(d => d.ownerId !== user.uid && !(d.memberIds || []).includes(user.uid));
          notifyStatus();
        },
        (err) => {
          try {
            handleFirestoreError(err, OperationType.LIST, 'mealPlans');
          } catch {}
        }
      );
    }

    // Start listening to user's own plan immediately
    subscribeToPlan(user.uid);
  });
}

// Expose cleanly to the inline app script in index.html
window.WhimsyCloud = {
  init: initCloudSync,
  signIn: signInWithGoogle,
  signOut: signOutAccount,
  saveState: saveCurrentStateToCloud,
  invitePartner: invitePartnerEmail,
  removeInvite: removePartnerInvite,
  acceptInvite: acceptHouseholdInvite,
  getStatus: getCloudStatus
};
window.dispatchEvent(new Event('whimsy-cloud-ready'));
