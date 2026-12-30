<p align="center"><img src="assets/logo/multibasy-mark.svg" alt="MultiBasy" width="120"></p>

<h1 align="center">MultiBasy</h1>

<p align="center">One self-hosted platform, two database engines: Supabase for large projects, PocketBase for small ones.</p>

**Status: in development.** The Supabase engine works today; the PocketBase engine is being built. The code and its history came from [supabase-multitenant](https://github.com/supabase-multitenant/supabase-multitenant).

MultiBasy is an independent project. It is not affiliated with or endorsed by Supabase or PocketBase.

## Run it

On a Linux server with ports 80 and 443 reachable:

```bash
git clone https://github.com/multibasy/multibasy.git
sudo multibasy/install.sh
```

The script builds the panel from the clone, generates its secrets and prints the address.

See [the Supabase engine guide](docs/supabase-engine.md) for Coolify, a server with Traefik, and local development. Guides are still under the project's former name.

## License

[MIT](LICENSE)
