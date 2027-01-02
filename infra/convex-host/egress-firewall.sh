#!/usr/bin/env bash
# Keeps the containers on the `codecast` docker network off the private ranges and the link-local range, apart from
# each other and the VPC resolver (README.md, "What the backend can reach from inside").
#
#   sudo bash egress-firewall.sh check     prints whether each rule is in place; changes nothing
#   sudo bash egress-firewall.sh apply     puts the rules in; running it again changes nothing
#   sudo bash egress-firewall.sh remove    takes exactly these rules out
#
# The rules live in DOCKER-USER, which docker reads before its own and never rewrites. They touch forwarded traffic
# only: the host's own agents and ssh are outside them. They do not survive a reboot by themselves:
# codecast-egress.service applies them after docker starts.
set -euo pipefail

NET=172.18.0.0/16
RESOLVER=172.31.0.2
CHAIN=DOCKER-USER
RULES=(
  "-s $NET -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  "-s $NET -d $NET -j RETURN"
  "-s $NET -d $RESOLVER -p udp --dport 53 -j RETURN"
  "-s $NET -d $RESOLVER -p tcp --dport 53 -j RETURN"
  "-s $NET -d 169.254.0.0/16 -j DROP"
  "-s $NET -d 10.0.0.0/8 -j DROP"
  "-s $NET -d 172.16.0.0/12 -j DROP"
  "-s $NET -d 192.168.0.0/16 -j DROP"
  "-s $NET -d 100.64.0.0/10 -j DROP"
)
IPT=${IPTABLES:-iptables}

# The network a container is on is a fact of the machine: refuse to write rules for one it does not have.
right_network() {
  local have
  have=$(docker network inspect codecast --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}')
  [[ " $have " == *" $NET "* ]] || { echo "the codecast network is on ${have:-nothing}, not $NET: edit NET first" >&2; exit 1; }
}

remove() {
  local rule
  for rule in "${RULES[@]}"; do
    # shellcheck disable=SC2086
    while $IPT -C $CHAIN $rule 2>/dev/null; do $IPT -D $CHAIN $rule; done
  done
}

case "${1:-}" in
  check)
    missing=0
    for rule in "${RULES[@]}"; do
      # shellcheck disable=SC2086
      if $IPT -C $CHAIN $rule 2>/dev/null; then echo "in    $rule"; else echo "out   $rule"; missing=1; fi
    done
    exit $missing
    ;;
  apply)
    right_network
    remove
    # The exceptions go in first and the drops after them, ahead of docker's own RETURN at the end of the chain.
    at=1
    for rule in "${RULES[@]}"; do
      # shellcheck disable=SC2086
      $IPT -I $CHAIN $at $rule
      at=$((at + 1))
    done
    ;;
  remove) remove ;;
  *) echo "usage: $0 check|apply|remove" >&2; exit 2 ;;
esac
