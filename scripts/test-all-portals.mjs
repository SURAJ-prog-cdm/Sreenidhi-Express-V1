async function testAll() {
  const baseUrl = (process.env.TEST_BASE_URL || 'http://localhost:3001').replace(/\/$/, '');
  console.log(`Testing all 5 portal authentication flows against ${baseUrl}...`);
  let failed = 0;

  const check = async (label, path, payload) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    const ok = res.ok && body?.success !== false && Boolean(body?.token || body?.driver || body?.student || body?.admin);
    console.log(`${label}:`, res.status, ok ? 'PASS' : 'FAIL', body);
    if (!ok) failed++;
  };

  await check('1. Admin Portal', '/api/admin/login', { adminId: 'admin@sreenidhi.edu.in', password: 'admin123' });
  await check('2. Driver Cabin (Route 51)', '/api/driver/login', { routeId: 'route-51', pin: '515151' });
  await check('3. Student Portal', '/api/students/login', { rollNumber: '26011CSEAI0109', password: 'student123' });
  await check('4. Faculty Portal', '/api/students/login', { rollNumber: '40000116', password: 'faculty123' });
  await check('5. Parent Portal', '/api/parents/login', { code: 'PARENT51' });

  if (failed > 0) {
    console.error(`\n❌ ${failed} portal login check(s) failed.`);
    process.exit(1);
  }
  console.log('\n✔ All 5 portal authentication flows passed.');
}
testAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
