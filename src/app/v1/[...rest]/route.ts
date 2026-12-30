/** A part of the hosted platform's API this server does not have says so, not with a web page. */
const none = () => Response.json({ message: 'This server does not offer that part of the Management API' }, { status: 404 })

export { none as DELETE, none as GET, none as PATCH, none as POST, none as PUT }
