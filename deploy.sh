#!/bin/bash

# After creating the repository on GitHub, run these commands:

# Add the remote repository
git remote add origin https://github.com/s-choung/english-call-app.git

# Rename branch to main
git branch -M main

# Push to GitHub
git push -u origin main

echo "Repository pushed to GitHub!"
echo ""
echo "To enable GitHub Pages:"
echo "1. Go to https://github.com/s-choung/english-call-app/settings/pages"
echo "2. Under 'Source', select 'Deploy from a branch'"
echo "3. Select 'main' branch and '/ (root)' folder"
echo "4. Click 'Save'"
echo ""
echo "Your app will be available at: https://s-choung.github.io/english-call-app/"