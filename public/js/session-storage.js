"use strict";

(() => {
  const persistentKeys = new Set([
    "teacherToken",
    "teacherAuth",
    "parentToken",
    "parentPhone",
    "referralCode",
    "referralLink",
    "userRole",
    "forceParentPinChange",
    "selectedStudentId",
    "parentStudents",
    "studentName",
    "level",
    "studentLevel",
    "studentId",
    "currentStudent",
    "currentStudentName",
    "currentStudentLevel",
    "loggedInStudent",
    "student",
  ]);

  const originalGetItem = Storage.prototype.getItem;
  const originalSetItem = Storage.prototype.setItem;
  const originalRemoveItem = Storage.prototype.removeItem;

  persistentKeys.forEach((key) => {
    const sessionValue = originalGetItem.call(sessionStorage, key);
    const localValue = originalGetItem.call(localStorage, key);
    if (sessionValue === null && localValue !== null) {
      originalSetItem.call(sessionStorage, key, localValue);
    }
  });

  function notifyNativeBridgeUser() {
    try {
      let phone = originalGetItem.call(localStorage, "parentPhone") || originalGetItem.call(sessionStorage, "parentPhone") || "";
      let studentId = originalGetItem.call(localStorage, "studentId") || originalGetItem.call(sessionStorage, "studentId") || "";
      let studentName = originalGetItem.call(localStorage, "studentName") || originalGetItem.call(sessionStorage, "studentName") || "";
      let level = originalGetItem.call(localStorage, "level") || originalGetItem.call(localStorage, "studentLevel") || originalGetItem.call(sessionStorage, "level") || originalGetItem.call(sessionStorage, "studentLevel") || "";

      // Also inspect JSON objects
      if (!phone || !studentId) {
        const candidateKeys = ["student", "loggedInStudent", "currentStudent", "parentUser"];
        for (const ck of candidateKeys) {
          try {
            const raw = originalGetItem.call(localStorage, ck) || originalGetItem.call(sessionStorage, ck);
            if (raw) {
              const obj = JSON.parse(raw);
              if (obj && typeof obj === "object") {
                if (!phone && (obj.parentPhone || obj.phone)) phone = obj.parentPhone || obj.phone;
                if (!studentId && (obj.id || obj.studentId)) studentId = obj.id || obj.studentId;
                if (!studentName && (obj.studentName || obj.name)) studentName = obj.studentName || obj.name;
                if (!level && (obj.level || obj.studentLevel)) level = obj.level || obj.studentLevel;
              }
            }
          } catch (_) {}
        }
      }

      if (window.MinasatyNative?.registerStudentUser && (phone || studentId || level)) {
        window.MinasatyNative.registerStudentUser(phone, studentId, studentName, level);
      }

      // Also register on backend /api/native-alerts/register
      if (phone || studentId || level) {
        fetch("/api/native-alerts/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            phone,
            studentId,
            studentName,
            level,
            fcmToken: window.MinasatyNative?.getFcmToken ? window.MinasatyNative.getFcmToken() : "",
          }),
        }).catch(() => {});
      }
    } catch (_) {}
  }
  window.notifyNativeBridgeUser = notifyNativeBridgeUser;
  window.requestMessengerOverlay = function() {
    if (window.MinasatyNative?.requestOverlayPermission) {
      window.MinasatyNative.requestOverlayPermission();
    }
  };

  // Auto-sync on script execution and after load
  setTimeout(notifyNativeBridgeUser, 600);
  setTimeout(notifyNativeBridgeUser, 2500);


  Storage.prototype.setItem = function setItem(key, value) {
    originalSetItem.call(this, key, value);
    if (this === sessionStorage && persistentKeys.has(key)) {
      originalSetItem.call(localStorage, key, value);
    }
    if (key === "parentPhone" || key === "studentId" || key === "studentLevel" || key === "level") {
      notifyNativeBridgeUser();
    }
  };

  Storage.prototype.removeItem = function removeItem(key) {
    originalRemoveItem.call(this, key);
    if (this === sessionStorage && persistentKeys.has(key)) {
      originalRemoveItem.call(localStorage, key);
    }
  };

  Storage.prototype.getItem = function getItem(key) {
    const value = originalGetItem.call(this, key);
    if (this === sessionStorage && value === null && persistentKeys.has(key)) {
      return originalGetItem.call(localStorage, key);
    }
    return value;
  };

  window.enablePushNotifications = async function enablePushNotifications({ requestPermission = true } = {}) {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) throw new Error("هذا المتصفح لا يدعم إشعارات الهاتف.");
    if (!window.isSecureContext) throw new Error("تفعيل التنبيهات يحتاج إلى اتصال HTTPS.");
    const token = sessionStorage.getItem("teacherToken") || sessionStorage.getItem("parentToken") || "";
    const parentPhone = sessionStorage.getItem("parentPhone") || localStorage.getItem("parentPhone") || "";
    const studentId = sessionStorage.getItem("studentId") || localStorage.getItem("studentId") || "";
    const level = sessionStorage.getItem("level") || sessionStorage.getItem("studentLevel") || "";

    const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    let publicKey = "";

    // Fetch public key
    if (!subscription) {
      const fetchHeaders = token ? { Authorization: `Bearer ${token}` } : {};
      const keyResponse = await fetch("/api/push/public-key", { headers: fetchHeaders });
      const keyData = await keyResponse.json().catch(() => ({}));
      if (!keyResponse.ok || !keyData.publicKey) throw new Error(keyData.error || "إشعارات الهاتف غير مفعلة بعد.");
      publicKey = keyData.publicKey;
    }

    let permission = Notification.permission;
    if (permission !== "granted") {
      if (permission === "denied") throw new Error("لم يسمح المتصفح بإشعارات الهاتف. غيّر الإذن من إعدادات الموقع ثم حاول مرة أخرى.");
      if (!requestPermission) throw new Error("لم يتم طلب إذن التنبيهات بعد.");
      permission = await Notification.requestPermission();
    }
    if (permission !== "granted") throw new Error("لم تسمح بإشعارات الهاتف.");

    if (!subscription) {
      const base64 = publicKey.replace(/-/g, "+").replace(/_/g, "/");
      const paddedBase64 = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
      const applicationServerKey = Uint8Array.from(atob(paddedBase64), (char) => char.charCodeAt(0));
      subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    }

    const postHeaders = { "Content-Type": "application/json" };
    if (token) postHeaders["Authorization"] = `Bearer ${token}`;

    const response = await fetch("/api/push/subscribe", {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({
        ...subscription.toJSON(),
        parentPhone,
        studentId,
        level,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "تعذر تفعيل الإشعارات.");
    return data;
  };

  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    if (Notification.permission === "granted") {
      window.setTimeout(() => {
        if (typeof window.enablePushNotifications === "function") {
          window.enablePushNotifications({ requestPermission: false }).catch(() => {});
        }
      }, 400);
    }
  }

  window.revokeServerSession = function revokeServerSession() {
    const token = sessionStorage.getItem("teacherToken") || sessionStorage.getItem("parentToken");
    if (!token) return Promise.resolve();
    return fetch("/api/auth/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      keepalive: true,
    }).catch(() => {});
  };

  const isLivePage = /-(live|public)\.html/i.test(window.location.pathname);
  const sessionCheckIntervalMs = isLivePage ? 300_000 : 180_000;
  let sessionRedirecting = false;

  function clearLocalAuthState() {
    [
      "teacherToken",
      "teacherAuth",
      "parentToken",
      "parentPhone",
      "userRole",
      "forceParentPinChange",
      "selectedStudentId",
      "parentStudents",
      "studentName",
      "level",
      "studentLevel",
      "studentId",
      "currentStudent",
      "currentStudentName",
      "currentStudentLevel",
      "loggedInStudent",
      "student",
    ].forEach((key) => {
      sessionStorage.removeItem(key);
    });
  }

  window.handleSessionTakeover = function handleSessionTakeover() {
    if (sessionStorage.getItem("teacherToken") || sessionStorage.getItem("userRole") === "teacher") {
      return; // The teacher is explicitly permitted to open PC and mobile concurrently
    }
    clearLocalAuthState();
    window.location.replace("/index.html?session=takeover");
  };

  async function checkActiveSession() {
    if (sessionRedirecting) return;
    const token = sessionStorage.getItem("teacherToken") || sessionStorage.getItem("parentToken");
    if (!token) return;

    try {
      const response = await fetch("/api/auth/session-status", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        cache: "no-store",
      });
      if (response.ok) return;
      // 428 means the parent must complete the PIN-change flow; do not replace
      // that intentional redirect with the single-session redirect.
      if (response.status === 428) return;
      if (response.status !== 401 && response.status !== 403) return;

      sessionRedirecting = true;
      clearLocalAuthState();
      window.location.replace("/index.html?session=revoked");
    } catch {
      // A temporary network error must not log the user out. The next poll
      // will retry, while the server remains the source of truth.
    }
  }

  if (sessionStorage.getItem("teacherToken") || sessionStorage.getItem("parentToken")) {
    window.setTimeout(checkActiveSession, isLivePage ? 10_000 : 1500);
    window.setInterval(() => {
      if (!document.hidden) {
        void checkActiveSession();
      }
    }, sessionCheckIntervalMs);
  }
})();
