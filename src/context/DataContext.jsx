/* ============================================
   Data Context — Manages skills, projects,
   certificates with Server Database as source
   of truth and LocalStorage read cache
   ============================================ */

import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';

const DataContext = createContext(null);

const STORAGE_KEYS = {
  skills: 'portfolio_skills',
  projects: 'portfolio_projects',
  certificates: 'portfolio_certificates',
};

// ---- Helper: LocalStorage read/write ----
function loadFromStorage(key, fallback = []) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function saveToStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    console.error('Failed to save to localStorage', e);
  }
}

async function parseErrorMessage(response, fallback) {
  try {
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = await response.json();
      if (data?.error && typeof data.error === 'string') return data.error;
    }
  } catch {
    // ignore parse failure
  }
  return fallback;
}

// ---- Provider Component ----
export function DataProvider({ children }) {
  const [skills, setSkills] = useState(() => loadFromStorage(STORAGE_KEYS.skills, []));
  const [projects, setProjects] = useState(() => loadFromStorage(STORAGE_KEYS.projects, []));
  const [certificates, setCertificates] = useState(() =>
    loadFromStorage(STORAGE_KEYS.certificates, [])
  );

  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [dataError, setDataError] = useState(null);

  // Prevents an older in-flight GET /api/data from overwriting newer mutations
  const mutationVersionRef = useRef(0);

  // Check auth session on startup
  useEffect(() => {
    let active = true;
    fetch('/api/auth/session', { credentials: 'same-origin', cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : { authenticated: false }))
      .then((data) => {
        if (active) setIsAuthenticated(data.authenticated === true);
      })
      .catch(() => {
        if (active) setIsAuthenticated(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const refreshData = useCallback(async () => {
    const versionAtStart = mutationVersionRef.current;
    try {
      const res = await fetch('/api/data', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) {
        const message = await parseErrorMessage(res, 'Failed to load data from server.');
        setDataError(message);
        return { success: false, error: message };
      }
      const data = await res.json();
      if (versionAtStart === mutationVersionRef.current) {
        if (Array.isArray(data.skills)) setSkills(data.skills);
        if (Array.isArray(data.projects)) setProjects(data.projects);
        if (Array.isArray(data.certificates)) setCertificates(data.certificates);
        setDataError(null);
      }
      return { success: true, data };
    } catch (err) {
      console.warn('Could not load data from server database, using cached local data:', err);
      setDataError('Unable to reach the server database. Showing cached data.');
      return { success: false, error: 'Unable to reach the server database.' };
    } finally {
      setIsLoadingData(false);
    }
  }, []);

  // Fetch initial data from server database
  useEffect(() => {
    let active = true;
    const versionAtStart = mutationVersionRef.current;

    fetch('/api/data', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(await parseErrorMessage(res, 'Failed to load data from server.'));
        }
        return res.json();
      })
      .then((data) => {
        if (!active || versionAtStart !== mutationVersionRef.current) return;
        if (Array.isArray(data.skills)) setSkills(data.skills);
        if (Array.isArray(data.projects)) setProjects(data.projects);
        if (Array.isArray(data.certificates)) setCertificates(data.certificates);
        setDataError(null);
      })
      .catch((err) => {
        if (!active) return;
        console.warn('Could not load data from server database, using cached local data:', err);
        setDataError(err?.message || 'Unable to reach the server database.');
      })
      .finally(() => {
        if (active) setIsLoadingData(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const authenticate = useCallback(async (password) => {
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ password }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.authenticated) {
        setIsAuthenticated(true);
        return { success: true };
      }
      return { success: false, error: data.error || 'Authentication failed.' };
    } catch {
      return { success: false, error: 'Unable to reach the authentication service.' };
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // ignore network errors on logout
    }
    setIsAuthenticated(false);
  }, []);

  // Persist server-synced state locally as a fast read cache
  useEffect(() => saveToStorage(STORAGE_KEYS.skills, skills), [skills]);
  useEffect(() => saveToStorage(STORAGE_KEYS.projects, projects), [projects]);
  useEffect(() => saveToStorage(STORAGE_KEYS.certificates, certificates), [certificates]);

  // Shared helper for server-backed CRUD mutations (never silently fakes local-only saves)
  const mutateServer = useCallback(async (url, options, fallbackError) => {
    try {
      const res = await fetch(url, {
        ...options,
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (res.status === 401) {
        setIsAuthenticated(false);
      }
      if (!res.ok) {
        const error = await parseErrorMessage(res, fallbackError);
        return { success: false, status: res.status, error };
      }
      const data = await res.json().catch(() => null);
      return { success: true, status: res.status, data };
    } catch (err) {
      console.error(fallbackError, err);
      return {
        success: false,
        status: 0,
        error: 'Unable to reach the server. Please make sure the backend server is running.',
      };
    }
  }, []);

  // ---- Skills CRUD ----
  const addSkill = useCallback(
    async (skill) => {
      const result = await mutateServer(
        '/api/skills',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(skill),
        },
        'Failed to save skill to server database.'
      );
      if (result.success && result.data) {
        mutationVersionRef.current += 1;
        setSkills((prev) => [...prev, result.data]);
      }
      return result;
    },
    [mutateServer]
  );

  const updateSkill = useCallback(
    async (id, updated) => {
      const result = await mutateServer(
        `/api/skills/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        },
        'Failed to update skill in server database.'
      );
      if (result.success && result.data) {
        mutationVersionRef.current += 1;
        setSkills((prev) => prev.map((s) => (String(s.id) === String(id) ? result.data : s)));
      }
      return result;
    },
    [mutateServer]
  );

  const deleteSkill = useCallback(
    async (id) => {
      const result = await mutateServer(
        `/api/skills/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
        'Failed to delete skill from server database.'
      );
      if (result.success) {
        mutationVersionRef.current += 1;
        setSkills((prev) => prev.filter((s) => String(s.id) !== String(id)));
      }
      return result;
    },
    [mutateServer]
  );

  // ---- Projects CRUD ----
  const addProject = useCallback(
    async (project) => {
      const result = await mutateServer(
        '/api/projects',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(project),
        },
        'Failed to save project to server database.'
      );
      if (result.success && result.data) {
        mutationVersionRef.current += 1;
        setProjects((prev) => [...prev, result.data]);
      }
      return result;
    },
    [mutateServer]
  );

  const updateProject = useCallback(
    async (id, updated) => {
      const result = await mutateServer(
        `/api/projects/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        },
        'Failed to update project in server database.'
      );
      if (result.success && result.data) {
        mutationVersionRef.current += 1;
        setProjects((prev) => prev.map((p) => (String(p.id) === String(id) ? result.data : p)));
      }
      return result;
    },
    [mutateServer]
  );

  const deleteProject = useCallback(
    async (id) => {
      const result = await mutateServer(
        `/api/projects/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
        'Failed to delete project from server database.'
      );
      if (result.success) {
        mutationVersionRef.current += 1;
        setProjects((prev) => prev.filter((p) => String(p.id) !== String(id)));
      }
      return result;
    },
    [mutateServer]
  );

  // ---- Certificates CRUD ----
  const addCertificate = useCallback(
    async (cert) => {
      const result = await mutateServer(
        '/api/certificates',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cert),
        },
        'Failed to save certificate to server database.'
      );
      if (result.success && result.data) {
        mutationVersionRef.current += 1;
        setCertificates((prev) => [...prev, result.data]);
      }
      return result;
    },
    [mutateServer]
  );

  const updateCertificate = useCallback(
    async (id, updated) => {
      const result = await mutateServer(
        `/api/certificates/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        },
        'Failed to update certificate in server database.'
      );
      if (result.success && result.data) {
        mutationVersionRef.current += 1;
        setCertificates((prev) => prev.map((c) => (String(c.id) === String(id) ? result.data : c)));
      }
      return result;
    },
    [mutateServer]
  );

  const deleteCertificate = useCallback(
    async (id) => {
      const result = await mutateServer(
        `/api/certificates/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
        'Failed to delete certificate from server database.'
      );
      if (result.success) {
        mutationVersionRef.current += 1;
        setCertificates((prev) => prev.filter((c) => String(c.id) !== String(id)));
      }
      return result;
    },
    [mutateServer]
  );

  const value = {
    skills, addSkill, updateSkill, deleteSkill,
    projects, addProject, updateProject, deleteProject,
    certificates, addCertificate, updateCertificate, deleteCertificate,
    isAuthenticated, authenticate, logout,
    isLoadingData, dataError, refreshData,
  };

  return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
}

// ---- Custom Hook ----
export function useData() {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used within a DataProvider');
  return ctx;
}
