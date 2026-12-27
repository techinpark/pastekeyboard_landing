export default {
  fetch(req) {
    const url = new URL(req.url);
    url.protocol = "https:";
    url.host = "pastekeyboard.com";
    return Response.redirect(url.toString(), 308);
  }
};
