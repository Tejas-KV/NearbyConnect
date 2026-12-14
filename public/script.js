/* =====================================================
   NEARBYCONNECT - script.js
   Firebase Auth + Firestore + Leaflet

   Firestore collections used:
     users/{uid}                 own profile (private)
     inviteCodes/{code}          6-char code -> owner uid
     connectionRequests/{id}     pending / accepted / rejected
     connections/{uidA_uidB}     accepted friends (IDs are sorted)
     sharing/{uid}               live location while sharing
     sharedPlaces/{id}           a place sent to one friend
===================================================== */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  addDoc,
  collection,
  query,
  where,
  onSnapshot,
  serverTimestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

/* =====================================================
   1. FIREBASE CONFIG
===================================================== */
const firebaseConfig = {
  apiKey: "AIzaSyDEAvI3JKo-tj3zpC5EPpGSosVDBSjYvXw",
  authDomain: "nearbyconnect-04.firebaseapp.com",
  projectId: "nearbyconnect-04",
  storageBucket: "nearbyconnect-04.firebasestorage.app",
  messagingSenderId: "508427526810",
  appId: "1:508427526810:web:86a21d0fd8bb162d243523",
  measurementId: "G-Z7629S5PFG"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

/* =====================================================
   2. CONSTANTS, STATE, HELPERS
===================================================== */
const $ = (id) => document.getElementById(id);

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const WRITE_INTERVAL_MS = 5000;
const GOOD_LOCATION_ACCURACY_METERS = 50;
const EXPIRY_CHECK_MS = 15000;
const COLORS = { me: "#2563eb", friend: "#16a34a" };

const state = {
  user: null,
  profile: null,

  // map layers
  map: null,
  myMarker: null,
  myAccuracy: null,
  searchMarker: null,
  previewMarker: null,
  friendMarkers: new Map(),

  // geolocation
  watchId: null,
  showMine: false,
  centerOnNextFix: false,
  lastPos: null,

  // my sharing session
  sharing: null,
  countdownTimer: null,
  lastWrite: 0,
  sharingWritePromise: null,
  sharingStopPromise: null,

  // data
  unsubs: [],
  friendListeners: new Map(),
  friendShare: new Map(),
  friendSeen: new Set(),
  connA: new Map(),
  connB: new Map(),
  connections: [],
  incoming: [],
  places: [],
  selectedPlaceId: null,

  expiryTimer: null,
  bannerTimer: null,
  permissionHintShown: false
};

function setMessage(el, text, type = "info") {
  if (!el) return;
  el.textContent = text;
  el.style.color =
    type === "error" ? "#dc2626" : type === "success" ? "#16a34a" : "";
}

function switchTab(tabId) {
  const tabIds = ["homeTab", "mapTab", "sharingTab", "accountTab"];

  tabIds.forEach((id) => {
    const panel = $(id);
    if (panel) panel.hidden = id !== tabId;
  });

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-current", active ? "page" : "false");
  });

  if (tabId === "mapTab" && state.map) {
    setTimeout(() => {
      state.map.invalidateSize();
      updateFriendMarkers();
    }, 150);
  }

  window.scrollTo({ top: 0, behavior: "smooth" });
}

function textSpan(text) {
  const s = document.createElement("span");
  s.textContent = text;
  return s;
}

function popupNode(title, subtitle) {
  const box = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = title;
  box.appendChild(strong);

  if (subtitle) {
    box.appendChild(document.createElement("br"));
    box.appendChild(document.createTextNode(subtitle));
  }

  return box;
}

function makeButton(label, className) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (className) b.className = className;
  return b;
}

function sortedId(a, b) {
  return [a, b].sort().join("_");
}

function isActive(data) {
  if (!data) return false;

  // Manual sharing stays active until the owner stops it.
  if (data.expiresAt === null) return true;

  // Timed sharing is active only until its expiry.
  return typeof data.expiresAt === "number"
    && data.expiresAt > Date.now();
}

function friendName(uid) {
  const c = state.connections.find((x) => x.friendUid === uid);
  return (c && c.name) || "A friend";
}

function formatClock(ms) {
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit"
  });
}

function notify(text) {
  const banner = $("notificationBanner");
  $("notificationMessage").textContent = text;
  banner.hidden = false;

  clearTimeout(state.bannerTimer);
  state.bannerTimer = setTimeout(() => {
    banner.hidden = true;
  }, 7000);
}

function onEnter(id, fn) {
  const el = $(id);
  if (!el) return;

  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      fn();
    }
  });
}

function randomCode() {
  const bytes = new Uint32Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) =>
    CODE_CHARS[b % CODE_CHARS.length]
  ).join("");
}

function friendlyAuthError(err) {
  switch (err && err.code) {
    case "auth/email-already-in-use":
      return "That email already has an account. Try logging in.";
    case "auth/invalid-email":
      return "That email address doesn't look right.";
    case "auth/weak-password":
      return "Password must be at least 6 characters.";
    case "auth/user-not-found":
    case "auth/wrong-password":
    case "auth/invalid-credential":
      return "Wrong email or password.";
    case "auth/too-many-requests":
      return "Too many attempts. Wait a minute and try again.";
    case "auth/network-request-failed":
      return "Network problem. Check your connection.";
    default:
      return "Something went wrong: " +
        ((err && err.message) || "unknown error");
  }
}

/* =====================================================
   3. AUTHENTICATION
===================================================== */
function setAuthBusy(busy) {
  $("signupBtn").disabled = busy;
  $("loginBtn").disabled = busy;
}

async function handleSignup() {
  const msg = $("authMessage");
  const email = $("email").value.trim();
  const password = $("password").value;

  if (!email || !password) {
    return setMessage(msg, "Enter your email and password.", "error");
  }

  if (password.length < 6) {
    return setMessage(msg, "Password must be at least 6 characters.", "error");
  }

  setAuthBusy(true);

  try {
    await createUserWithEmailAndPassword(auth, email, password);
    setMessage(msg, "Account created!", "success");
  } catch (err) {
    setMessage(msg, friendlyAuthError(err), "error");
  } finally {
    setAuthBusy(false);
  }
}

async function handleLogin() {
  const msg = $("authMessage");
  const email = $("email").value.trim();
  const password = $("password").value;

  if (!email || !password) {
    return setMessage(msg, "Enter your email and password.", "error");
  }

  setAuthBusy(true);

  try {
    await signInWithEmailAndPassword(auth, email, password);
    setMessage(msg, "");
  } catch (err) {
    setMessage(msg, friendlyAuthError(err), "error");
  } finally {
    setAuthBusy(false);
  }
}

async function handleLogout() {
  try {
    await stopSharing(
      "You logged out. Your location is not being shared."
    );
  } catch (e) {
    console.warn(e);
  }

  cleanup();
  await signOut(auth);
}

onAuthStateChanged(auth, async (user) => {
  cleanup();

  if (!user) {
    state.user = null;
    state.profile = null;

    $("authSection").hidden = false;
    $("appSection").hidden = true;
    $("profileSetup").hidden = true;
    $("dashboardContent").hidden = true;
    $("password").value = "";
    return;
  }

  state.user = user;
  $("authSection").hidden = true;
  $("appSection").hidden = false;

  try {
    const snap = await getDoc(doc(db, "users", user.uid));

    if (state.user !== user) return;

    const profile = snap.exists() ? snap.data() : null;

    if (!profile || !profile.displayName) {
      $("profileSetup").hidden = false;
      $("dashboardContent").hidden = true;
    } else {
      startDashboard(profile);
    }
  } catch (err) {
    console.error("PROFILE LOAD ERROR:", err);
    $("profileSetup").hidden = false;
    $("dashboardContent").hidden = true;

    setMessage(
      $("profileMessage"),
      "Could not load your profile: " + err.message,
      "error"
    );
  }
});

/* =====================================================
   4. PROFILE
===================================================== */
async function saveProfile() {
  const msg = $("profileMessage");
  const name = $("displayName").value.trim();

  if (name.length < 2) {
    return setMessage(msg, "Name must be at least 2 characters.", "error");
  }

  if (!state.user) return;

  const btn = $("saveProfileBtn");
  btn.disabled = true;

  try {
    await setDoc(
      doc(db, "users", state.user.uid),
      {
        displayName: name,
        email: state.user.email,
        updatedAt: serverTimestamp()
      },
      { merge: true }
    );

    const snap = await getDoc(doc(db, "users", state.user.uid));
    setMessage(msg, "");
    startDashboard(snap.data());
  } catch (err) {
    console.error("SAVE PROFILE ERROR:", err);
    setMessage(
      msg,
      "Could not save profile: " + err.message,
      "error"
    );
  } finally {
    btn.disabled = false;
  }
}

function startDashboard(profile) {
  state.profile = profile;

  $("profileSetup").hidden = true;
  $("dashboardContent").hidden = false;

  $("profileName").textContent =
    "Display name: " + profile.displayName;
  $("userEmail").textContent = state.user.email;

  $("profileNameAccount").textContent =
    "Display name: " + profile.displayName;
  $("userEmailAccount").textContent = state.user.email;

  switchTab("homeTab");

  const inviteFromLink =
    new URLSearchParams(window.location.search).get("invite");

  if (inviteFromLink && /^[A-Z0-9]{6}$/i.test(inviteFromLink)) {
    $("friendCode").value = inviteFromLink.toUpperCase();

    setMessage(
      $("connectionMessage"),
      "Invitation code loaded. Press Send Request to connect.",
      "success"
    );
  }

  initMap();
  updateSharingUI();
  ensureInviteCode();
  listenIncomingRequests();
  listenConnections();
  listenReceivedPlaces();
  resumeSharingIfActive();

  state.expiryTimer = setInterval(
    refreshFriendViews,
    EXPIRY_CHECK_MS
  );

  setMessage($("mapStatus"), "Map is ready.");
}

/* =====================================================
   5. INVITE CODE + CONNECTION REQUESTS
===================================================== */
async function ensureInviteCode() {
  const el = $("inviteCode");

  try {
    let code = state.profile.inviteCode;

    if (!code) {
      for (let i = 0; i < 8 && !code; i++) {
        const candidate = randomCode();
        const snap = await getDoc(doc(db, "inviteCodes", candidate));

        if (!snap.exists()) {
          await setDoc(doc(db, "inviteCodes", candidate), {
            uid: state.user.uid,
            name: state.profile.displayName,
            createdAt: serverTimestamp()
          });

          await setDoc(
            doc(db, "users", state.user.uid),
            { inviteCode: candidate },
            { merge: true }
          );

          code = candidate;
        }
      }
    }

    if (!code) throw new Error("Could not find a free code");

    state.profile.inviteCode = code;
    el.textContent = code;
    el.title = "Tap to copy";
    el.style.cursor = "pointer";
  } catch (err) {
    console.error("INVITE CODE ERROR:", err);
    el.textContent = "Could not generate a code. Refresh the page.";
  }
}

async function copyInviteCode() {
  const code = state.profile && state.profile.inviteCode;
  if (!code) return;

  try {
    await navigator.clipboard.writeText(code);
    setMessage(
      $("connectionMessage"),
      "Invitation code copied.",
      "success"
    );
  } catch (e) {
    setMessage(
      $("connectionMessage"),
      "Your code is " + code,
      "info"
    );
  }
}

async function shareInviteLink() {
  const code = state.profile && state.profile.inviteCode;

  if (!code) {
    return setMessage(
      $("connectionMessage"),
      "Your invitation code is not ready yet.",
      "error"
    );
  }

  const inviteUrl = new URL(window.location.href);
  inviteUrl.searchParams.set("invite", code);

  const link = inviteUrl.toString();

  try {
    if (navigator.share) {
      await navigator.share({
        title: "Join me on NearbyConnect",
        text: "Use this invitation link to send me a connection request on NearbyConnect.",
        url: link
      });
    } else {
      await navigator.clipboard.writeText(link);

      setMessage(
        $("connectionMessage"),
        "Invitation link copied. Share it with your friend.",
        "success"
      );
    }
  } catch (err) {
    if (err.name !== "AbortError") {
      setMessage(
        $("connectionMessage"),
        "Copy this invitation link: " + link,
        "info"
      );
    }
  }
}

async function sendRequest() {
  const msg = $("connectionMessage");
  const code = $("friendCode").value.trim().toUpperCase();

  if (code.length !== 6) {
    return setMessage(
      msg,
      "Enter the 6-character invitation code.",
      "error"
    );
  }

  const btn = $("sendRequestBtn");
  btn.disabled = true;

  try {
    const me = state.user.uid;
    const codeSnap = await getDoc(doc(db, "inviteCodes", code));

    if (!codeSnap.exists()) {
      return setMessage(
        msg,
        "That code wasn't found. Check it and try again.",
        "error"
      );
    }

    const target = codeSnap.data();
    const toUid = target.uid;
    const targetName = target.name || "your friend";

    if (toUid === me) {
      return setMessage(
        msg,
        "That's your own code. Send it to a friend instead.",
        "error"
      );
    }

    if (state.connections.some((c) => c.friendUid === toUid)) {
      return setMessage(
        msg,
        `You're already connected with ${targetName}.`,
        "error"
      );
    }

    if (
      state.incoming.some(
        (r) => r.fromUid === toUid && r.status === "pending"
      )
    ) {
      return setMessage(
        msg,
        `${targetName} already sent you a request. Accept it below.`,
        "error"
      );
    }

    const existing = await getDocs(
      query(
        collection(db, "connectionRequests"),
        where("fromUid", "==", me),
        where("toUid", "==", toUid)
      )
    );

    if (existing.docs.some((d) => d.data().status === "pending")) {
      return setMessage(
        msg,
        `You already sent ${targetName} a request.`,
        "error"
      );
    }

    await addDoc(collection(db, "connectionRequests"), {
      fromUid: me,
      toUid,
      fromName: state.profile.displayName,
      toName: target.name || "",
      status: "pending",
      createdAt: serverTimestamp()
    });

    $("friendCode").value = "";

    setMessage(
      msg,
      `Request sent to ${targetName}.`,
      "success"
    );
  } catch (err) {
    console.error("SEND REQUEST ERROR:", err);
    setMessage(
      msg,
      "Could not send request: " + err.message,
      "error"
    );
  } finally {
    btn.disabled = false;
  }
}

function listenIncomingRequests() {
  let first = true;

  const q = query(
    collection(db, "connectionRequests"),
    where("toUid", "==", state.user.uid)
  );

  const unsub = onSnapshot(
    q,
    (snap) => {
      state.incoming = snap.docs.map((d) => ({
        id: d.id,
        ...d.data()
      }));

      if (!first) {
        snap.docChanges().forEach((ch) => {
          const data = ch.doc.data();

          if (
            ch.type === "added" &&
            data.status === "pending" &&
            !ch.doc.metadata.hasPendingWrites
          ) {
            notify(
              `${data.fromName || "Someone"} wants to connect with you.`
            );
          }
        });
      }

      first = false;
      renderIncoming();
    },
    (err) => {
      console.error("REQUESTS LISTENER ERROR:", err);
      setMessage(
        $("connectionMessage"),
        "Could not load requests: " + err.message,
        "error"
      );
    }
  );

  state.unsubs.push(unsub);
}

function renderIncoming() {
  const box = $("incomingRequests");
  const pending = state.incoming.filter(
    (r) => r.status === "pending"
  );

  box.replaceChildren();

  if (!pending.length) {
    box.textContent = "No requests yet.";
    return;
  }

  for (const req of pending) {
    const row = document.createElement("div");
    row.className = "request-item";

    const who = document.createElement("strong");
    who.textContent = req.fromName || "Someone";

    const text = textSpan(" wants to connect. ");

    const acceptBtn = makeButton("Accept");
    const rejectBtn = makeButton("Reject", "secondary");
    const both = [acceptBtn, rejectBtn];

    acceptBtn.addEventListener(
      "click",
      () => respondToRequest(req, true, both)
    );

    rejectBtn.addEventListener(
      "click",
      () => respondToRequest(req, false, both)
    );

    row.append(who, text, acceptBtn, rejectBtn);
    box.appendChild(row);
  }
}

async function respondToRequest(req, accept, buttons) {
  buttons.forEach((b) => (b.disabled = true));

  try {
    await updateDoc(
      doc(db, "connectionRequests", req.id),
      {
        status: accept ? "accepted" : "rejected",
        respondedAt: serverTimestamp()
      }
    );

    if (accept) await createConnection(req);
  } catch (err) {
    console.error("RESPOND ERROR:", err);

    setMessage(
      $("connectionMessage"),
      "Could not update the request: " + err.message,
      "error"
    );

    buttons.forEach((b) => (b.disabled = false));
  }
}

async function createConnection(req) {
  const [u1, u2] = [req.fromUid, req.toUid].sort();
  const ref = doc(db, "connections", `${u1}_${u2}`);

  const existing = await getDoc(ref);
  if (existing.exists()) return;

  const names = {
    [req.fromUid]: req.fromName || "",
    [req.toUid]: state.profile.displayName
  };

  await setDoc(ref, {
    user1: u1,
    user2: u2,
    user1Name: names[u1],
    user2Name: names[u2],
    requestId: req.id,
    createdAt: serverTimestamp()
  });
}

/* =====================================================
   6. CONNECTIONS + FRIEND LOCATIONS
===================================================== */
function listenConnections() {
  const uid = state.user.uid;

  const make = (key) => {
    let first = true;

    return (snap) => {
      state[key] = new Map(
        snap.docs.map((d) => [d.id, d.data()])
      );

      if (!first) {
        snap.docChanges().forEach((ch) => {
          if (ch.type === "added") {
            const d = ch.doc.data();
            const other =
              d.user1 === uid ? d.user2Name : d.user1Name;

            notify(
              `You are now connected with ${other || "a new friend"}.`
            );
          }
        });
      }

      first = false;
      onConnectionsChanged();
    };
  };

  const onError = (err) => {
    console.error("CONNECTIONS LISTENER ERROR:", err);
    setMessage(
      $("connectionMessage"),
      "Could not load connections: " + err.message,
      "error"
    );
  };

  state.unsubs.push(
    onSnapshot(
      query(
        collection(db, "connections"),
        where("user1", "==", uid)
      ),
      make("connA"),
      onError
    ),
    onSnapshot(
      query(
        collection(db, "connections"),
        where("user2", "==", uid)
      ),
      make("connB"),
      onError
    )
  );
}

function onConnectionsChanged() {
  if (!state.user) return;

  const uid = state.user.uid;
  const merged = new Map([...state.connA, ...state.connB]);

  state.connections = [...merged.entries()].map(([id, d]) => {
    const iAmUser1 = d.user1 === uid;

    return {
      id,
      friendUid: iAmUser1 ? d.user2 : d.user1,
      name: (
        iAmUser1 ? d.user2Name : d.user1Name
      ) || "Connected member"
    };
  });

  syncFriendListeners();
  refreshFriendViews();
}

function syncFriendListeners() {
  const wanted = new Set(
    state.connections.map((c) => c.friendUid)
  );

  for (const [uid, unsub] of state.friendListeners) {
    if (!wanted.has(uid)) {
      unsub();
      state.friendListeners.delete(uid);
      state.friendShare.delete(uid);
      state.friendSeen.delete(uid);
    }
  }

  for (const uid of wanted) {
    if (state.friendListeners.has(uid)) continue;

    const unsub = onSnapshot(
      doc(db, "sharing", uid),
      (snap) => {
        const data = snap.exists() ? snap.data() : null;
        const wasActive = isActive(
          state.friendShare.get(uid)
        );

        state.friendShare.set(uid, data);

        if (
          state.friendSeen.has(uid) &&
          !wasActive &&
          isActive(data)
        ) {
          notify(
            `${friendName(uid)} started sharing their location.`
          );
        }

        state.friendSeen.add(uid);
        refreshFriendViews();
      },
      (err) => {
        console.warn("FRIEND LOCATION LISTENER ERROR:", err);

        state.friendShare.set(uid, null);
        state.friendSeen.add(uid);

        if (!state.permissionHintShown) {
          state.permissionHintShown = true;

          setMessage(
            $("mapStatus"),
            "Couldn't read a friend's location. Make sure the latest Firestore rules are published.",
            "error"
          );
        }

        refreshFriendViews();
      }
    );

    state.friendListeners.set(uid, unsub);
  }
}

function refreshFriendViews() {
  updateFriendMarkers();
  updateMapStats();
  renderConnections();

  const updated = $("connectionsLastUpdated");

  if (updated) {
    updated.textContent =
      "Last updated: " + new Date().toLocaleTimeString();
  }
}

function updateMapStats() {
  const total = state.connections.length;

  const sharing = state.connections.filter((c) =>
    isActive(state.friendShare.get(c.friendUid))
  ).length;

  $("mapFriendsTotal").textContent = String(total);
  $("mapFriendsSharing").textContent = String(sharing);
  $("mapFriendsNotSharing").textContent =
    String(total - sharing);

  $("homeConnectionsTotal").textContent = String(total);
  $("homeConnectionsSharing").textContent = String(sharing);
}

function updateFriendMarkers() {
  if (!state.map) return;

  const wanted = new Set();

  for (const c of state.connections) {
    const d = state.friendShare.get(c.friendUid);

    if (
      !isActive(d) ||
      typeof d.lat !== "number" ||
      typeof d.lng !== "number"
    ) {
      continue;
    }

    wanted.add(c.friendUid);

    let marker = state.friendMarkers.get(c.friendUid);

    if (!marker) {
      marker = L.circleMarker([d.lat, d.lng], {
        radius: 10,
        color: "#ffffff",
        weight: 3,
        fillColor: COLORS.friend,
        fillOpacity: 1
      }).addTo(state.map);

      marker.bindTooltip(
        textSpan(c.name),
        {
          permanent: true,
          direction: "top",
          offset: [0, -8]
        }
      );

      marker.bindPopup(popupNode(c.name));
      state.friendMarkers.set(c.friendUid, marker);
    } else {
      marker.setLatLng([d.lat, d.lng]);
    }

    marker.setTooltipContent(textSpan(c.name));

    marker.setPopupContent(
      popupNode(
        c.name,
        "Updated " +
          new Date(d.updatedAt || Date.now()).toLocaleTimeString()
      )
    );
  }

  for (const [uid, marker] of state.friendMarkers) {
    if (!wanted.has(uid)) {
      marker.remove();
      state.friendMarkers.delete(uid);
    }
  }
}

function showFriendOnMap(uid) {
  const marker = state.friendMarkers.get(uid);

  if (!marker || !state.map) return;

  switchTab("mapTab");

  setTimeout(() => {
    state.map.invalidateSize();
    state.map.flyTo(marker.getLatLng(), 16);
    marker.openPopup();
  }, 180);
}

function renderConnections() {
  const container = $("connectionsList");
  container.replaceChildren();

  if (!state.connections.length) {
    container.textContent = "No connections yet.";
    return;
  }

  for (const c of state.connections) {
    const share = state.friendShare.get(c.friendUid);
    const active = isActive(share);

    const item = document.createElement("div");
    item.className = "connection-item";

    const avatar = document.createElement("div");
    avatar.className = "connection-avatar";
    avatar.textContent = c.name
      ? c.name.charAt(0).toUpperCase()
      : "?";

    const info = document.createElement("div");
    info.className = "connection-info";

    const name = document.createElement("strong");
    name.textContent = c.name;

    const status = document.createElement("div");
    status.className = "status-text";
    status.textContent = "Connected";

    const sharingStatus = document.createElement("div");
    sharingStatus.className = "status-text";

    if (active) {
      sharingStatus.textContent =
        share.expiresAt === null
          ? "Sharing: On (until manually stopped)"
          : `Sharing: On (until ${formatClock(share.expiresAt)})`;

      sharingStatus.style.color = COLORS.friend;
    } else if (state.friendSeen.has(c.friendUid)) {
      sharingStatus.textContent = "Sharing: Off";
      sharingStatus.style.color = "#6b7280";
    } else {
      sharingStatus.textContent =
        "Checking sharing setting...";
    }

    info.append(name, status, sharingStatus);
    item.append(avatar, info);

    if (active) {
      const showBtn = makeButton(
        "Show on Map",
        "secondary"
      );

      showBtn.addEventListener(
        "click",
        () => showFriendOnMap(c.friendUid)
      );

      item.appendChild(showBtn);
    }

    const removeBtn = makeButton(
      "Remove Friend",
      "remove-friend-btn"
    );

    removeBtn.addEventListener("click", async () => {
      if (!confirm(`Remove ${c.name} from your connections?`)) {
        return;
      }

      removeBtn.disabled = true;

      try {
        await deleteDoc(doc(db, "connections", c.id));

        setMessage(
          $("connectionMessage"),
          `${c.name} was removed.`,
          "success"
        );
      } catch (err) {
        console.error("REMOVE FRIEND ERROR:", err);

        setMessage(
          $("connectionMessage"),
          "Could not remove friend: " + err.message,
          "error"
        );

        removeBtn.disabled = false;
      }
    });

    item.appendChild(removeBtn);
    container.appendChild(item);
  }
}

/* =====================================================
   7. MAP
===================================================== */
function initMap() {
  if (!state.map) {
    if (typeof L === "undefined") {
      setMessage(
        $("mapStatus"),
        "The map library failed to load. Check your connection.",
        "error"
      );
      return;
    }

    state.map = L.map("liveMap").setView([20, 0], 2);

    L.tileLayer(
      "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
      {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap contributors"
      }
    ).addTo(state.map);
  }

  setTimeout(
    () => state.map && state.map.invalidateSize(),
    150
  );
}

function drawMine() {
  if (!state.map || !state.lastPos) return;

  const { lat, lng, accuracy } = state.lastPos;

  if (!state.myMarker) {
    state.myMarker = L.circleMarker([lat, lng], {
      radius: 9,
      color: "#ffffff",
      weight: 3,
      fillColor: COLORS.me,
      fillOpacity: 1
    }).addTo(state.map);

    state.myMarker.bindTooltip(
      "You",
      {
        permanent: true,
        direction: "top",
        offset: [0, -8]
      }
    );
  } else {
    state.myMarker.setLatLng([lat, lng]);
  }

  if (!state.myAccuracy) {
    state.myAccuracy = L.circle([lat, lng], {
      radius: accuracy || 0,
      color: COLORS.me,
      weight: 1,
      fillOpacity: 0.1,
      interactive: false
    }).addTo(state.map);
  } else {
    state.myAccuracy.setLatLng([lat, lng]);
    state.myAccuracy.setRadius(accuracy || 0);
  }
}

function clearMine() {
  if (state.myMarker) state.myMarker.remove();
  if (state.myAccuracy) state.myAccuracy.remove();

  state.myMarker = null;
  state.myAccuracy = null;
}

/* ---------- geolocation ---------- */
function geoAvailable(target) {
  if (!("geolocation" in navigator)) {
    setMessage(
      target,
      "Your browser doesn't support location.",
      "error"
    );
    return false;
  }

  if (!window.isSecureContext) {
    setMessage(
      target,
      "Location only works on HTTPS or localhost. Open the site with https://.",
      "error"
    );
    return false;
  }

  return true;
}

function updateWatch() {
  const needed = state.showMine || !!state.sharing;

  if (needed && state.watchId === null) {
    state.watchId = navigator.geolocation.watchPosition(
      onPosition,
      onGeoError,
      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 60000
      }
    );
  } else if (!needed && state.watchId !== null) {
    navigator.geolocation.clearWatch(state.watchId);
    state.watchId = null;
  }
}

/* =====================================================
   GPS LOCATION HANDLING
   Accepts every valid coordinate reading.
   GPS accuracy is informational only.
===================================================== */
function onPosition(pos) {
  const lat = Number(pos.coords.latitude);
  const lng = Number(pos.coords.longitude);
  const reportedAccuracy = Number(pos.coords.accuracy);

  const accuracy = Number.isFinite(reportedAccuracy) && reportedAccuracy > 0
    ? reportedAccuracy
    : 0;

  const validCoordinates =
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 &&
    lng >= -180 && lng <= 180;

  // Accept every location reading with valid coordinates, regardless of
  // the reported accuracy. Accuracy is displayed as information only.
  if (!validCoordinates) {
    const warning =
      "The device returned invalid coordinates. Waiting for a valid location reading.";

    if (state.showMine) {
      setMessage($("mapStatus"), warning, "error");
    }

    if (state.sharing) {
      setMessage($("sharingMessage"), warning, "error");
    }

    return;
  }

  state.lastPos = { lat, lng, accuracy };

  const accuracyWarning = accuracy > GOOD_LOCATION_ACCURACY_METERS
    ? `Location accepted. Reported GPS accuracy is approximately ±${Math.round(accuracy)} m; the position may be less precise.`
    : accuracy > 0
      ? `Location accuracy: approximately ±${Math.round(accuracy)} m.`
      : "Location accepted; GPS accuracy information is unavailable.";

  if (state.showMine) {
    drawMine();

    if (state.centerOnNextFix && state.map) {
      state.centerOnNextFix = false;

      state.map.setView(
        [state.lastPos.lat, state.lastPos.lng],
        Math.max(state.map.getZoom(), 15)
      );
    }

    setMessage(
      $("mapStatus"),
      accuracyWarning,
      accuracy > GOOD_LOCATION_ACCURACY_METERS || accuracy === 0 ? "error" : "success"
    );
  }

  if (
    state.sharing &&
    Date.now() - state.lastWrite >= WRITE_INTERVAL_MS
  ) {
    writeSharing();
  }
}

function onGeoError(err) {
  let message = "Getting your location timed out. Trying again...";

  if (err.code === 1) {
    message =
      "Location permission was denied. Allow location access in your browser settings.";
  }

  if (err.code === 2) {
    message = "Your location is unavailable right now.";
  }

  setMessage($("mapStatus"), message, "error");

  if (state.sharing) {
    setMessage($("sharingMessage"), message, "error");
  }
}

function showMyLocation() {
  if (!geoAvailable($("mapStatus"))) return;

  state.showMine = true;
  state.centerOnNextFix = true;

  setMessage($("mapStatus"), "Finding your location.");
  updateWatch();

  if (state.lastPos) {
    drawMine();
    state.centerOnNextFix = false;

    state.map && state.map.setView(
      [state.lastPos.lat, state.lastPos.lng],
      Math.max(state.map.getZoom(), 15)
    );

    setMessage(
      $("mapStatus"),
      "Showing your live location.",
      "success"
    );
  }
}

function locateMe() {
  if (!geoAvailable($("mapStatus"))) return;

  if (!state.showMine) {
    showMyLocation();
    return;
  }

  if (state.lastPos && state.map) {
    state.map.flyTo(
      [state.lastPos.lat, state.lastPos.lng],
      16
    );
  } else {
    state.centerOnNextFix = true;
  }
}

function stopMyLocation() {
  state.showMine = false;
  state.centerOnNextFix = false;

  clearMine();
  updateWatch();

  setMessage(
    $("mapStatus"),
    state.sharing
      ? "Your marker is hidden, but you are still sharing with your connections."
      : "Stopped showing your location."
  );
}

/* ---------- place search + sharing a place ---------- */
async function searchPlace() {
  const status = $("mapStatus");
  const q = $("mapSearchInput").value.trim();

  if (!q) {
    return setMessage(
      status,
      "Type a place to search for.",
      "error"
    );
  }

  if (!state.map) return;

  const btn = $("mapSearchBtn");
  btn.disabled = true;
  setMessage(status, "Searching...");

  try {
    const res = await fetch(
      "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=" +
        encodeURIComponent(q),
      {
        headers: { Accept: "application/json" }
      }
    );

    if (!res.ok) {
      throw new Error("Search service returned " + res.status);
    }

    const results = await res.json();

    if (!results.length) {
      return setMessage(
        status,
        "No place found for that search.",
        "error"
      );
    }

    const r = results[0];

    showSearchResult({
      name: String(r.display_name || q).slice(0, 180),
      lat: parseFloat(r.lat),
      lng: parseFloat(r.lon)
    });

    setMessage(
      status,
      "Found it. Tap the pin to share this place.",
      "success"
    );
  } catch (err) {
    console.error("SEARCH ERROR:", err);

    setMessage(
      status,
      "Search failed: " + err.message,
      "error"
    );
  } finally {
    btn.disabled = false;
  }
}

function showSearchResult(place) {
  if (state.searchMarker) {
    state.searchMarker.remove();
  }

  const box = popupNode(place.name);
  box.appendChild(document.createElement("br"));

  const shareBtn = makeButton("Share with my connections");
  shareBtn.style.marginTop = "8px";
  shareBtn.addEventListener(
    "click",
    () => sharePlace(place)
  );

  box.appendChild(shareBtn);

  state.searchMarker = L.marker(
    [place.lat, place.lng]
  ).addTo(state.map).bindPopup(box).openPopup();

  state.map.flyTo([place.lat, place.lng], 15);
}

async function sharePlace(place) {
  const status = $("mapStatus");
  const friends = state.connections;

  if (!friends.length) {
    return setMessage(
      status,
      "Connect with a friend first to share a place.",
      "error"
    );
  }

  if (
    !confirm(
      `Share "${place.name}" with ${friends.length} connection${friends.length === 1 ? "" : "s"}?`
    )
  ) {
    return;
  }

  try {
    for (let i = 0; i < friends.length; i += 10) {
      const batch = writeBatch(db);

      for (const f of friends.slice(i, i + 10)) {
        batch.set(doc(collection(db, "sharedPlaces")), {
          fromUid: state.user.uid,
          fromName: state.profile.displayName,
          toUid: f.friendUid,
          name: place.name,
          lat: place.lat,
          lng: place.lng,
          createdAt: serverTimestamp()
        });
      }

      await batch.commit();
    }

    setMessage(
      status,
      "Place shared with your connections.",
      "success"
    );
  } catch (err) {
    console.error("SHARE PLACE ERROR:", err);

    setMessage(
      status,
      "Could not share the place: " + err.message,
      "error"
    );
  }
}

/* ---------- received places ---------- */
function listenReceivedPlaces() {
  let first = true;

  const q = query(
    collection(db, "sharedPlaces"),
    where("toUid", "==", state.user.uid)
  );

  const time = (p) =>
    p.createdAt && p.createdAt.toMillis
      ? p.createdAt.toMillis()
      : Date.now();

  const unsub = onSnapshot(
    q,
    (snap) => {
      state.places = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => time(b) - time(a));

      if (!first) {
        snap.docChanges().forEach((ch) => {
          if (
            ch.type === "added" &&
            !ch.doc.metadata.hasPendingWrites
          ) {
            const d = ch.doc.data();

            notify(
              `${d.fromName || "A friend"} shared a place with you: ${d.name}`
            );
          }
        });
      }

      first = false;

      if (
        state.selectedPlaceId &&
        !state.places.some(
          (p) => p.id === state.selectedPlaceId
        )
      ) {
        clearPreview();
      }

      renderPlaces();
    },
    (err) => {
      console.error("PLACES LISTENER ERROR:", err);

      setMessage(
        $("receivedLocationStatus"),
        "Could not load shared places: " + err.message,
        "error"
      );
    }
  );

  state.unsubs.push(unsub);
}

function renderPlaces() {
  const list = $("receivedPlacesList");
  list.replaceChildren();

  if (!state.places.length) {
    const p = document.createElement("p");
    p.className = "empty-received-places";
    p.textContent = "No shared places to display yet.";
    list.appendChild(p);
    return;
  }

  for (const place of state.places) {
    const item = document.createElement("div");

    item.className =
      "received-place-item" +
      (place.id === state.selectedPlaceId ? " selected" : "");

    const info = document.createElement("div");

    const title = document.createElement("strong");
    title.textContent = place.name;

    const from = document.createElement("div");
    from.className = "status-text";
    from.textContent =
      "From " + (place.fromName || "a friend");

    info.append(title, from);

    const selectBtn = makeButton("Select");
    selectBtn.addEventListener(
      "click",
      () => selectPlace(place.id)
    );

    const dismissBtn = makeButton("Dismiss", "secondary");

    dismissBtn.addEventListener("click", async () => {
      dismissBtn.disabled = true;

      try {
        await deleteDoc(
          doc(db, "sharedPlaces", place.id)
        );
      } catch (err) {
        console.error("DISMISS PLACE ERROR:", err);
        dismissBtn.disabled = false;
      }
    });

    item.append(info, selectBtn, dismissBtn);
    list.appendChild(item);
  }
}

function selectPlace(id) {
  const place = state.places.find((p) => p.id === id);
  if (!place) return;

  state.selectedPlaceId = id;

  $("receivedPlaceName").textContent = place.name;
  $("receivedLocationStatus").textContent =
    `Selected a place from ${place.fromName || "a friend"}.`;

  $("viewReceivedLocationBtn").disabled = false;
  $("clearReceivedLocationBtn").disabled = false;

  renderPlaces();
}

function viewReceivedPlace() {
  const place = state.places.find(
    (p) => p.id === state.selectedPlaceId
  );

  if (!place || !state.map) return;

  if (state.previewMarker) {
    state.previewMarker.remove();
  }

  state.previewMarker = L.marker(
    [place.lat, place.lng]
  )
    .addTo(state.map)
    .bindPopup(
      popupNode(
        place.name,
        "Shared by " + (place.fromName || "a friend")
      )
    );

  $("liveMap").scrollIntoView({
    behavior: "smooth",
    block: "center"
  });

  state.map.flyTo([place.lat, place.lng], 16);
  state.previewMarker.openPopup();
}

function clearPreview() {
  if (state.previewMarker) {
    state.previewMarker.remove();
  }

  state.previewMarker = null;
  state.selectedPlaceId = null;

  $("receivedPlaceName").textContent = "None";
  $("receivedLocationStatus").textContent =
    "No shared place selected.";

  $("viewReceivedLocationBtn").disabled = true;
  $("clearReceivedLocationBtn").disabled = true;

  renderPlaces();
}

/* =====================================================
   8. LOCATION SHARING
===================================================== */

function updateSharingUI() {
  const on = !!state.sharing;

  $("sharingStatusDot").classList.toggle("active", on);

  $("sharingStatusText").textContent = on
    ? "Location sharing is on"
    : "Location sharing is off";

  $("sharingToggleBtn").hidden = on;
  $("sharingStopBtn").hidden = !on;
  $("sharingCountdown").hidden = !on;
  $("sharingDuration").disabled = on;
}

function tickCountdown() {
  if (!state.sharing) return;

  // Manual sharing has no expiry timer.
  if (state.sharing.expiresAt === null) {
    $("sharingCountdown").textContent =
      "Sharing until you turn it off.";
    return;
  }

  const left = state.sharing.expiresAt - Date.now();

  if (left <= 0) {
    stopSharing(
      "Sharing time ended. Your location is no longer shared."
    );
    return;
  }

  const m = Math.floor(left / 60000);
  const s = Math.floor((left % 60000) / 1000);

  $("sharingCountdown").textContent =
    `Time left: ${m}:${String(s).padStart(2, "0")}`;
}

function beginSharingSession(expiresAt) {
  state.sharing = { expiresAt };
  state.lastWrite = 0;

  updateSharingUI();
  tickCountdown();

  clearInterval(state.countdownTimer);
  state.countdownTimer = null;

  // Only timed sharing needs a countdown.
  if (expiresAt !== null) {
    state.countdownTimer = setInterval(
      tickCountdown,
      1000
    );
  }

  updateWatch();

  if (state.lastPos) {
    writeSharing();
  }
}

async function startSharing() {
  const msg = $("sharingMessage");

  // Do not start while a previous stop is still running.
  if (state.sharing || state.sharingStopPromise) return;

  if (!geoAvailable(msg)) return;

  const selectedDuration = $("sharingDuration").value;
  let expiresAt = null;

  // "until-off" means no automatic expiry.
  if (selectedDuration !== "until-off") {
    const minutes = Number(selectedDuration);

    if (!Number.isFinite(minutes) || minutes <= 0) {
      setMessage(
        msg,
        "Please select a valid sharing duration.",
        "error"
      );
      return;
    }

    expiresAt = Date.now() + minutes * 60000;
  }

  setMessage(msg, "Getting your location...");

  beginSharingSession(expiresAt);

  const session = state.sharing;
  const user = state.user;

  try {
    await setDoc(
      doc(db, "users", user.uid),
      {
        locationSharingEnabled: true,
        sharingExpiresAt: expiresAt
      },
      { merge: true }
    );

    // If Stop was pressed while this save was running,
    // make sure the profile flag remains off.
    if (
      state.user !== user ||
      state.sharing !== session
    ) {
      await setDoc(
        doc(db, "users", user.uid),
        {
          locationSharingEnabled: false,
          sharingExpiresAt: null
        },
        { merge: true }
      );
    }
  } catch (e) {
    console.warn("Could not save sharing flag", e);

    setMessage(
      msg,
      "Sharing started, but its status could not be saved: " + e.message,
      "error"
    );
  }
}

async function writeSharing() {
  if (!state.sharing || !state.lastPos || !state.user) {
    return;
  }

  // Prevent overlapping location writes.
  if (state.sharingWritePromise) {
    return state.sharingWritePromise;
  }

  const session = state.sharing;
  const user = state.user;
  const position = { ...state.lastPos };

  state.lastWrite = Date.now();

  const writeTask = (async () => {
    const { lat, lng, accuracy } = position;
    const msg = $("sharingMessage");

    try {
      await setDoc(
        doc(db, "sharing", user.uid),
        {
          name: state.profile.displayName,
          lat,
          lng,
          accuracy: accuracy || 0,
          expiresAt: session.expiresAt,
          updatedAt: Date.now()
        }
      );

      // Do not update the UI if this session has stopped.
      if (
        state.user !== user ||
        state.sharing !== session
      ) {
        return;
      }

      const n = state.connections.length;
      let statusMessage;

      if (!n) {
        statusMessage =
          "You're sharing, but you have no connections yet.";
      } else if (session.expiresAt === null) {
        statusMessage =
          `Sharing with ${n} connection${n === 1 ? "" : "s"} until you turn it off.`;
      } else {
        statusMessage =
          `Sharing with ${n} connection${n === 1 ? "" : "s"} until ${formatClock(session.expiresAt)}.`;
      }

      const accuracyNote = position.accuracy > GOOD_LOCATION_ACCURACY_METERS
        ? ` Reported GPS accuracy is approximately ±${Math.round(position.accuracy)} m; the position may be less precise.`
        : position.accuracy > 0
          ? ` Reported GPS accuracy is approximately ±${Math.round(position.accuracy)} m.`
          : " GPS accuracy information is unavailable.";

      setMessage(
        msg,
        statusMessage + accuracyNote,
        position.accuracy > GOOD_LOCATION_ACCURACY_METERS || position.accuracy === 0
          ? "error"
          : "success"
      );

    } catch (err) {
      console.error("WRITE SHARING ERROR:", err);

      if (
        state.user === user &&
        state.sharing === session
      ) {
        setMessage(
          msg,
          "Could not share your location: " + err.message,
          "error"
        );
      }
    }
  })();

  state.sharingWritePromise = writeTask;

  try {
    await writeTask;
  } finally {
    if (state.sharingWritePromise === writeTask) {
      state.sharingWritePromise = null;
    }
  }
}

async function stopSharing(
  message = "Your location is not being shared."
) {
  // Avoid multiple simultaneous stop operations.
  if (state.sharingStopPromise) {
    return state.sharingStopPromise;
  }

  const user = state.user;

  // Stop local sharing immediately.
  state.sharing = null;

  clearInterval(state.countdownTimer);
  state.countdownTimer = null;

  updateSharingUI();
  updateWatch();

  setMessage($("sharingMessage"), message);

  if (!user) return;

  const stopTask = (async () => {
    try {
      // Wait for an already-running location update to finish.
      // Then delete the document so that update cannot recreate it.
      if (state.sharingWritePromise) {
        await state.sharingWritePromise;
      }

      await deleteDoc(
        doc(db, "sharing", user.uid)
      );

      await setDoc(
        doc(db, "users", user.uid),
        {
          locationSharingEnabled: false,
          sharingExpiresAt: null
        },
        { merge: true }
      );

    } catch (err) {
      console.warn("Could not completely stop sharing", err);

      setMessage(
        $("sharingMessage"),
        "Sharing was switched off on this device, but the server could not be updated. Check your connection and try Stop again.",
        "error"
      );
    }
  })();

  state.sharingStopPromise = stopTask;

  try {
    await stopTask;
  } finally {
    if (state.sharingStopPromise === stopTask) {
      state.sharingStopPromise = null;
    }
  }
}

async function resumeSharingIfActive() {
  const user = state.user;

  try {
    const snap = await getDoc(
      doc(db, "sharing", user.uid)
    );

    if (state.user !== user || !snap.exists()) {
      return;
    }

    const data = snap.data();

    if (isActive(data)) {
      if (!geoAvailable($("sharingMessage"))) {
        return;
      }

      beginSharingSession(data.expiresAt);

      setMessage(
        $("sharingMessage"),
        data.expiresAt === null
          ? "Your manual-stop location sharing has resumed."
          : "Your timed location sharing has resumed.",
        "success"
      );

    } else {
      await deleteDoc(
        doc(db, "sharing", user.uid)
      );
    }

  } catch (err) {
    console.warn("Resume sharing failed", err);
  }
}

/* =====================================================
   9. CLEANUP
===================================================== */
function cleanup() {
  state.unsubs.forEach((fn) => {
    try {
      fn();
    } catch (e) {
      // ignore
    }
  });

  state.unsubs = [];

  state.friendListeners.forEach((fn) => {
    try {
      fn();
    } catch (e) {
      // ignore
    }
  });

  state.friendListeners.clear();
  state.friendShare.clear();
  state.friendSeen.clear();

  clearInterval(state.expiryTimer);
  clearInterval(state.countdownTimer);

  if (state.watchId !== null) {
    navigator.geolocation.clearWatch(state.watchId);
    state.watchId = null;
  }

  state.showMine = false;
  state.centerOnNextFix = false;
  state.sharing = null;
  state.lastPos = null;
  state.permissionHintShown = false;

  clearMine();

  for (const m of state.friendMarkers.values()) {
    m.remove();
  }

  state.friendMarkers.clear();

  if (state.searchMarker) {
    state.searchMarker.remove();
  }

  if (state.previewMarker) {
    state.previewMarker.remove();
  }

  state.searchMarker = null;
  state.previewMarker = null;

  state.connA = new Map();
  state.connB = new Map();
  state.connections = [];
  state.incoming = [];
  state.places = [];
  state.selectedPlaceId = null;

  $("incomingRequests").textContent = "No requests yet.";
  $("connectionsList").textContent = "No connections yet.";
  $("connectionsLastUpdated").textContent = "Last updated: Never";
  $("inviteCode").textContent = "Generating code...";
  $("connectionMessage").textContent = "";
  $("notificationBanner").hidden = true;

  $("mapFriendsTotal").textContent = "0";
  $("mapFriendsSharing").textContent = "0";
  $("mapFriendsNotSharing").textContent = "0";

  $("receivedPlaceName").textContent = "None";
  $("receivedLocationStatus").textContent =
    "No shared place selected.";

  $("viewReceivedLocationBtn").disabled = true;
  $("clearReceivedLocationBtn").disabled = true;

  const placesList = $("receivedPlacesList");
  placesList.replaceChildren();

  const empty = document.createElement("p");
  empty.className = "empty-received-places";
  empty.textContent = "No shared places to display yet.";
  placesList.appendChild(empty);

  updateSharingUI();

  setMessage(
    $("sharingMessage"),
    "Your location is not being shared."
  );
}

/* =====================================================
   10. EVENT WIRING
===================================================== */
$("signupBtn").addEventListener("click", handleSignup);
$("loginBtn").addEventListener("click", handleLogin);
$("logoutBtn").addEventListener("click", handleLogout);
$("saveProfileBtn").addEventListener("click", saveProfile);

$("inviteCode").addEventListener("click", copyInviteCode);
$("sendRequestBtn").addEventListener("click", sendRequest);

$("friendCode").addEventListener("input", (e) => {
  e.target.value = e.target.value.toUpperCase();
});

$("refreshConnectionsBtn").addEventListener("click", () => {
  refreshFriendViews();

  setMessage(
    $("connectionMessage"),
    "Connections refreshed.",
    "success"
  );
});

$("sharingToggleBtn").addEventListener(
  "click",
  startSharing
);

$("sharingStopBtn").addEventListener(
  "click",
  () => stopSharing()
);

$("mapSearchBtn").addEventListener("click", searchPlace);
$("startMyLocationBtn").addEventListener("click", showMyLocation);
$("locateMeBtn").addEventListener("click", locateMe);
$("stopMyLocationBtn").addEventListener("click", stopMyLocation);

$("viewReceivedLocationBtn").addEventListener(
  "click",
  viewReceivedPlace
);

$("clearReceivedLocationBtn").addEventListener(
  "click",
  clearPreview
);

onEnter("password", handleLogin);
onEnter("displayName", saveProfile);
onEnter("friendCode", sendRequest);
onEnter("mapSearchInput", searchPlace);

$("shareInviteLinkBtn").addEventListener(
  "click",
  shareInviteLink
);

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    switchTab(btn.dataset.tab);
  });
});
