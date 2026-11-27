export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        status: "ok",
        service: "sheegra-backend"
      });
    }

    return Response.json({
      message: "Sheegra Worker is running"
    });
  }
};
