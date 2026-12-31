package api

import (
	"context"
	"slices"
	"strings"

	"github.com/momja/Jigsmith/internal/store"
)

// A prompt can name an app before there is an artifact to link it to.
// Only an approved link has a connection ID. A reference to a service is
// an intention to use it, never an account selection or permission.
type promptApp struct {
	Ref         string
	ID          string
	App         string
	Account     string
	Icon        string
	ShowAccount bool
	Saved       bool
}

func (app promptApp) Linked() bool { return app.ID != "" }

type promptApps []promptApp

func (apps promptApps) linked(id string) *promptApp {
	for i := range apps {
		if id != "" && apps[i].ID == id {
			return &apps[i]
		}
	}
	return nil
}

// The picker and the send gate use the same directory. A linked reference
// cannot turn into an unlinked suggestion after a revocation. Named apps
// appear once, even when several accounts are saved. The person chooses
// which account to use in the normal access review.
func (ro *Router) promptApps(ctx context.Context, ownerID int64, a *store.Artifact) (promptApps, error) {
	service := ro.cfg.Connections
	if service == nil || !ro.cfg.Relay.Enabled || (a != nil && a.OwnerID != ownerID) {
		return nil, nil
	}
	var artifactID string
	if a != nil {
		artifactID = a.ID
	}
	accounts, linkedAccounts, err := service.PromptAccounts(ctx, ownerID, artifactID)
	if err != nil {
		return nil, err
	}
	directory := ro.connectionDirectory()
	accountCount := make(map[string]int)
	for _, c := range accounts {
		accountCount[connectionSetupID(c.Kind, c.Provider)]++
	}
	linked := make(map[string]bool)
	saved := make(map[string]bool)
	custom := make(map[string]bool)
	var apps promptApps
	for _, card := range connectionCards(accounts) {
		c := card.Connection
		card.App = directory.forAccount(c)
		name := card.App.Name
		if c.Kind == "native" {
			name = connectionHost(c.Origins)
		}
		if name == "" || c.Status != "active" || (c.Kind != "native" && card.App.ID == "") {
			continue
		}
		card.Linked = linkedAccounts[c.ID]
		if card.Linked {
			card.MissingOrigins = missingConnectionOrigins(c, a)
		}
		if card.CanChat() {
			if c.Kind == "native" {
				linked["saved:"+name] = true
			} else {
				linked[card.App.ID] = true
			}
			multiple := accountCount[connectionSetupID(c.Kind, c.Provider)] > 1
			apps = append(apps, promptApp{Ref: "linked:" + c.ID, ID: c.ID, App: name, Icon: card.App.Icon,
				Account: card.Label, ShowAccount: multiple && card.Label != name})
		} else if c.Kind == "native" {
			// Custom services have no provider name. Only their verified host
			// identifies them, never the label, path or credential.
			custom[name] = true
		} else {
			saved[card.App.ID] = true
		}
	}
	for name := range custom {
		ref := "saved:" + name
		if !linked[ref] {
			apps = append(apps, promptApp{Ref: ref, App: name, Saved: true})
		}
	}
	for _, p := range directory.providers {
		key := connectionSetupID(p.kind, p.ID)
		if !p.Enabled || p.kind == "native" || linked[key] {
			continue
		}
		// As in access review, a provider ID can be repointed between
		// selection and sending. Bind the choice to the service itself.
		if identity := service.RequestFingerprint(p.ID); identity != "" {
			apps = append(apps, promptApp{Ref: "app:" + identity, App: p.Name, Icon: p.icon, Saved: saved[key]})
		}
	}
	slices.SortFunc(apps, func(a, b promptApp) int {
		if a.Linked() != b.Linked() {
			if a.Linked() {
				return -1
			}
			return 1
		}
		if a.Saved != b.Saved {
			if a.Saved {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.App), strings.ToLower(b.App))
	})
	return apps, nil
}

// Resolve again for the session's own artifact at submission. Never take a
// service name, account label or claim of access from a draft or a URL.
func (ro *Router) resolvePromptApps(ctx context.Context, ownerID int64, artifactID string, refs []string) (promptApps, error) {
	a, err := ro.cfg.Store.GetArtifact(ctx, ownerID, artifactID)
	if err != nil || a == nil {
		return nil, err
	}
	apps, err := ro.promptApps(ctx, ownerID, a)
	if err != nil {
		return nil, err
	}
	if len(refs) > len(apps) {
		return nil, nil
	}
	available := make(map[string]promptApp, len(apps))
	for _, app := range apps {
		available[app.Ref] = app
	}
	var selected promptApps
	for _, ref := range refs {
		app, ok := available[ref]
		if !ok {
			return nil, nil
		}
		selected = append(selected, app)
		delete(available, ref)
	}
	return selected, nil
}
