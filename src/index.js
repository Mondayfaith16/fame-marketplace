export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        success: true,
        message: "FAME backend is running"
      });
    }

    if (url.pathname === "/api/database-test") {
      try {
        const result = await env.DB.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
        ).all();

        return Response.json({
          success: true,
          message: "FAME database connected",
          tableCount: result.results.length,
          tables: result.results.map(row => row.name)
        });
      } catch (error) {
        return Response.json({
          success: false,
          message: "Database connection failed",
          error: error.message
        }, { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
