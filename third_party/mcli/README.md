# mcli

The app and the Docker image include `mcli`, the [Silo object storage client](https://github.com/pgsty/mc). It is a maintained fork of the MinIO Client by PGSTY, and a separate program under the [GNU AGPL v3](LICENSE). See [NOTICE](NOTICE) and [CREDITS](CREDITS) for its authors. MinIO no longer publishes open source releases of the original.

The files are the unchanged builds of PGSTY. The commands are the same as those of `mc`. The app keeps using the connections that `mc` saved.

- Release: [RELEASE.2026-12-26T00-00-00Z](https://github.com/pgsty/mc/releases/tag/RELEASE.2026-12-26T00-00-00Z)
- Source code: <https://github.com/pgsty/mc/tree/d0f8ffa4ded599b5fd24fd71214b788909e64df6>

`SHA256SUMS` has the checksums of the archives, as published with the release, and of the program in each of them. The Docker build and the desktop packages are compared with it.

## Updating it

1. Change the release in the `Dockerfile` and in this file.
2. Put the new checksums in `SHA256SUMS`. Compare the archives with the `checksums.txt` of the release.
3. Replace `mcli` and `mcli.exe` in the main folder of the repository with the files from the archives for Linux and Windows x64.
4. Read the changes of the release, then run `npm test` in `server` and try a migration. The app depends on the output of `mirror`, `diff`, `ls`, `du` and `stat`.
