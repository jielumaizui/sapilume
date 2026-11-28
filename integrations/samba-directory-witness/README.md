# Samba/Btrfs directory evidence

Sapilume uses this opt-in server integration for automatic cleanup on a macOS SMB directory binding. The SMB share must export the root of one dedicated Btrfs subvolume and use the Unix permissions of the named Samba account for file access. One Core process can configure one witness share.

## Configure the share

Keep the Samba account's existing access to the data. Give that account write access only to the witness request directory as needed. The response directory and its parent must be controlled by root. Configure Samba to accept only that same authenticated account on the share, preserve its Unix identity and require SMB encryption. When changing the share ACL, close old tree connections that the new ACL denies.

Create these three directories at the share root:

| Path | Owner | Mode |
| --- | --- | --- |
| `.sapilume-directory-witness` | root | `0755` |
| `.sapilume-directory-witness/request` | the Samba account | `0700` |
| `.sapilume-directory-witness/response` | root | `0755` |

On the server, use Python 3 and OpenSSL 3. Keep an Ed25519 private key and a separate 32-byte random token secret outside the shared subvolume. Keep both under the server administrator's control and retain them across service restarts. Start the provider as root so it can check the original Btrfs handle. The provider opens newly observed paths with the Samba account's Unix privileges.

```sh
python3 serve.py \
  --root /srv/data-share \
  --user data-reader \
  --mount-source '//data-reader@files.example/data' \
  --private-key /etc/sapilume-directory-witness/server.pem \
  --token-secret /etc/sapilume-directory-witness/token.key
```

Set `SAPILUME_DIRECTORY_SMB_WITNESS` in the Core process environment to a JSON object with `rootPath` (the canonical macOS mount point), `mountSource` (the exact SMB source shown by `mount`, including the authenticated account) and `publicKey` (the server's PEM public key). Use the ordinary Sapilume directory authorization flow and run an initial scan while the files are still accessible. An existing binding enrolls currently visible files on its next scan. A file that was already absent has no original object evidence.

The provider answers fresh requests using Btrfs object handles. Sapilume verifies the response for the exact request and share, then stores the share identity and original file evidence on the existing directory binding and entry. After an interruption, a remount must confirm the same share identity under the same directory authorization. Hidden and moved objects remain active while their original links exist. A certified last unlink uses the existing Source deletion flow. Unresolved observations remain scan gaps.
