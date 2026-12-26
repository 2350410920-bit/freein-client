# Security

## Reporting a problem

Email **zhypixa1@gmail.com** with `freein security` in the subject.

Please do not open a public issue for a vulnerability. Include what you ran, what it did, and what
you expected, and the version from `freein status` if you can get it.

We will reply to confirm we have it, and tell you when a fix ships. There is no bug bounty.

## Scope

In scope: the client in this repository, meaning what `freein setup` writes and what the harness
plugins render. Anything that makes setup write somewhere it should not, keeps a secret it should
not, sends data somewhere it should not, or lets a remote party run code on the machine.

Also in scope: the hosted endpoint, for anything it does wrong with your data, your key or your
traffic. The endpoint's source is not published, but a report about its behaviour is still a
report.

Out of scope: the upstream model providers' own services, and reports that only say the tool shows
ads - that is the product, it is disclosed, and it is one command to remove.

## Supported versions

The latest version published on npm. Older versions get a fix only if the fix is trivial.
