# Ticket: private networks with their own small subnets

Status: idea, not planned for 0.5.0.

A Supabase project uses two Docker networks. With Docker's default address pools a server has about
31, so about 25 Supabase projects would fit with one network each and about 12 with two. The panel
could give each private network its own /28 and use nothing from the pools.

To settle before building it:

- (a) Docker checks a hand-given subnet against its own networks only, not, as far as we know, against
  the host's routes. A chosen range could cover a LAN or a VPN of the server.
- (b) Host firewall rules that match by address range would not cover networks outside their range.
